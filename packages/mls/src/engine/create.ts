import { generateKeyPackageWithKey, createGroup as mlsCreateGroup } from 'ts-mls'

import { bindingLimitsOf, type GroupAnchor } from '../anchor.js'
import { tokenSetOf } from '../capability-tokens.js'
import type { ControllerHeadResolutionOptions } from '../embedded-resolver.js'
import { buildLeafCapabilities, withJudging } from '../group-context.js'
import { defaultKeyPackageLifetime } from '../group-credential.js'
import { leafKeyPair, type MLSIdentity } from '../identity.js'
import type { DeviceRegistry } from '../registry.js'
import type { GroupExtension, GroupOptions, YieldOptions } from '../types.js'
import { verifyLeafCredential } from './authentication.js'
import { makeEngineCredential as makeMLSCredential } from './credential.js'
import { toEngineCapabilities, toEngineExtensions } from './extensions.js'
import { type NativeState, nativeContext } from './native-state.js'
import type { EngineContext } from './state.js'

export type PrepareEngineCreatorParams = {
  identity: MLSIdentity
  options: GroupOptions & YieldOptions & ControllerHeadResolutionOptions
  anchor: GroupAnchor
  registry?: DeviceRegistry
}

export async function prepareEngineCreator({
  identity,
  options,
  anchor,
  registry,
}: PrepareEngineCreatorParams) {
  const leafKey = leafKeyPair(identity)
  const mlsCredential = makeMLSCredential({ identity, controller: options?.controller })
  if (options?.controller != null) {
    const limits = bindingLimitsOf(anchor)
    await verifyLeafCredential({
      credential: mlsCredential,
      signaturePublicKey: leafKey.publicKey,
      deps: {
        controllerHeadCache: options.controllerHeadCache,
        tokens: () => ({ held: new Map(), carried: tokenSetOf(options.capabilityTokens ?? []) }),
        resolveControllerChain: options.resolveControllerChain,
        crypto: options.crypto,
        yield: options.yield,
        judging: () => ({ registry, stage: 'full', mode: 'admit', yield: options.yield }),
        leafLifetime: () => limits.leafLifetime,
        trustedGrantLifetime: () => limits.trustedGrantLifetime,
        directGrantsOnly: () => limits.directGrantsOnly,
      },
    })
  }
  return async function createEngineGroup(params: {
    groupID: string
    context: EngineContext
    extensions: Array<GroupExtension>
  }) {
    const { groupID, context, extensions } = params
    const state = await withJudging({
      context: nativeContext(context),
      judging: {
        registry,
        stage: 'full',
        mode: 'admit',
        yield: options.yield,
        controllerHeadCache: options.controllerHeadCache,
      },
      fn: async (judgedContext) => {
        const keyPackage = await generateKeyPackageWithKey({
          lifetime: defaultKeyPackageLifetime(),
          credential: mlsCredential,
          signatureKeyPair: {
            signKey: leafKey.privateKey,
            publicKey: leafKey.publicKey,
          },
          cipherSuite: nativeContext(judgedContext).cipherSuite,
          capabilities: toEngineCapabilities(
            buildLeafCapabilities(extensions, options?.capabilities),
          ),
        })
        return mlsCreateGroup({
          context: nativeContext(judgedContext),
          groupId: new TextEncoder().encode(groupID),
          keyPackage: keyPackage.publicPackage,
          privateKeyPackage: keyPackage.privatePackage,
          extensions: toEngineExtensions(extensions),
        })
      },
    })
    return { state: state as NativeState }
  }
}

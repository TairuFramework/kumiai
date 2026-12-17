import { generateKeyPackageWithKey, createGroup as mlsCreateGroup } from 'ts-mls'

import type { GroupAnchor } from '../anchor.js'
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
  const mlsCredential = makeMLSCredential({ identity, controller: options?.controller })
  if (options?.controller != null) {
    await verifyLeafCredential({
      credential: mlsCredential,
      signaturePublicKey: leafKeyPair(identity).publicKey,
      deps: {
        controllerHeadCache: options.controllerHeadCache,
        tokens: () => ({ held: new Map(), carried: tokenSetOf(options.capabilityTokens ?? []) }),
        resolveControllerChain: options.resolveControllerChain,
        crypto: options.crypto,
        yield: options.yield,
        judging: () => ({ registry, stage: 'full', mode: 'admit', yield: options.yield }),
        leafLifetime: () => anchor.leafLifetime ?? 86_400,
        trustedGrantLifetime: () => anchor.trustedGrantLifetime ?? 2_592_000,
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
            signKey: leafKeyPair(identity).privateKey,
            publicKey: leafKeyPair(identity).publicKey,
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

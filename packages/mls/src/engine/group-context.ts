import type { CryptoOptions } from '@kokuin/token'
import {
  type ClientConfig,
  defaultKeyPackageEqualityConfig,
  defaultLifetimeConfig,
  defaultPaddingConfig,
} from 'ts-mls'

import type { GroupAnchor } from '../anchor.js'
import { type TokenLookup, tokenSetOf } from '../capability-tokens.js'
import type { ResolveControllerChain } from '../credential.js'
import {
  type ControllerHeadResolutionOptions,
  createControllerHeadCache,
} from '../embedded-resolver.js'
import { HUB_CONTROLLER_EXTENSION_TYPE } from '../hub-controller.js'
import { denySetOf } from '../registry.js'
import type { GroupExtension, GroupOptions, LeafCapabilities, YieldOptions } from '../types.js'
import { createDIDAuthenticationService, type JudgingContext } from './authentication.js'
import { createEngineContext } from './context.js'
import { defaultLeafCapabilities } from './extensions.js'
import { type NativeContext, nativeContext } from './native-state.js'
import type { EngineContext } from './state.js'

const EMPTY_DENY: ReadonlySet<string> = new Set()

export const KUMIAI_KEY_RETENTION_CONFIG: Readonly<{
  retainGenerations: number
  retainEpochs: number
  maxForwardSteps: number
}> = Object.freeze({
  retainGenerations: 256,
  retainEpochs: 1,
  maxForwardSteps: 512,
})

export function isGenerationExpired(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ValidationError' &&
    error.message === 'Desired gen in the past'
  )
}

export function isRatchetWindowExceeded(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ValidationError' &&
    error.message === 'Desired generation too far in the future'
  )
}

export function kumiaiClientConfig(): ClientConfig {
  return {
    keyRetentionConfig: {
      retainKeysForGenerations: KUMIAI_KEY_RETENTION_CONFIG.retainGenerations,
      retainKeysForEpochs: KUMIAI_KEY_RETENTION_CONFIG.retainEpochs,
      maximumForwardRatchetSteps: KUMIAI_KEY_RETENTION_CONFIG.maxForwardSteps,
    },
    lifetimeConfig: { ...defaultLifetimeConfig },
    paddingConfig: structuredClone(defaultPaddingConfig),
    keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
  }
}

export function copyClientConfig(config: ClientConfig): ClientConfig {
  const equality = config.keyPackageEqualityConfig
  return {
    keyRetentionConfig: structuredClone(config.keyRetentionConfig),
    lifetimeConfig: structuredClone(config.lifetimeConfig),
    paddingConfig: structuredClone(config.paddingConfig),
    keyPackageEqualityConfig: {
      compareKeyPackages: equality.compareKeyPackages.bind(equality),
      compareKeyPackageToLeafNode: equality.compareKeyPackageToLeafNode.bind(equality),
    },
  }
}

export type DeviceDenyHolder = ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions & {
    resolveControllerChain?: ResolveControllerChain
    tokens: () => TokenLookup
    provider: () => ReadonlySet<string>
    judging?: () => JudgingContext
    leafLifetime?: number
    trustedGrantLifetime?: number
  }

const DENY_HOLDERS = new WeakMap<EngineContext, DeviceDenyHolder>()

export function deviceDenyHolderFor(context: EngineContext): DeviceDenyHolder | undefined {
  return DENY_HOLDERS.get(nativeContext(context))
}

export type WithJudgingParams<T> = {
  context: EngineContext
  judging: JudgingContext
  tokens?: TokenLookup
  fn: (context: EngineContext) => Promise<T>
}

export async function withJudging<T>({
  context,
  judging,
  tokens,
  fn,
}: WithJudgingParams<T>): Promise<T> {
  const holder = deviceDenyHolderFor(nativeContext(context))
  if (holder == null) throw new Error('Missing judging holder')
  const registry = judging.registry
  const scopedHolder: DeviceDenyHolder = {
    ...holder,
    controllerHeadCache: judging.controllerHeadCache ?? createControllerHeadCache(),
    tokens: tokens == null ? holder.tokens : () => tokens,
    yield: judging.yield,
    provider: registry == null ? holder.provider : () => denySetOf(registry),
    judging: () => judging,
  }
  const scopedContext = { ...nativeContext(context), authService: authenticationFor(scopedHolder) }
  DENY_HOLDERS.set(scopedContext, scopedHolder)
  return fn(scopedContext)
}

function authenticationFor(holder: DeviceDenyHolder): NativeContext['authService'] {
  return createDIDAuthenticationService({
    get crypto() {
      return holder.crypto
    },
    get yield() {
      return holder.yield
    },
    get controllerHeadCache() {
      return holder.controllerHeadCache
    },
    get resolveControllerChain() {
      return holder.resolveControllerChain
    },
    tokens: () => holder.tokens(),
    deviceDenySet: () => holder.provider(),
    judging: () => holder.judging?.() ?? { stage: 'full', mode: 'admit' },
    mayKeepDeniedIssuer: () => holder.judging?.().mode === 'retain',
    leafLifetime: () => holder.leafLifetime,
    trustedGrantLifetime: () => holder.trustedGrantLifetime,
  })
}

export async function resolveMLSContext(
  options?: GroupOptions,
  anchor?: GroupAnchor,
): Promise<EngineContext> {
  const holder = createDenyHolder(anchor, options)
  const context = await createEngineContext({
    crypto: options?.crypto,
    ciphersuiteName: options?.ciphersuiteName,
    authService: authenticationFor(holder),
  })
  DENY_HOLDERS.set(nativeContext(context), holder)
  return nativeContext(context)
}

export type CreateMLSContextParams = {
  cipherSuite: NativeContext['cipherSuite']
  anchor?: GroupAnchor
  clientConfig?: ClientConfig
  options?: GroupOptions
}

export function createMLSContext({
  cipherSuite,
  anchor,
  clientConfig,
  options,
}: CreateMLSContextParams): EngineContext {
  const holder = createDenyHolder(anchor, options)
  const authService = authenticationFor(holder)
  const context = {
    cipherSuite,
    authService,
    clientConfig: clientConfig == null ? kumiaiClientConfig() : copyClientConfig(clientConfig),
  } as NativeContext as NativeContext
  DENY_HOLDERS.set(nativeContext(context), holder)
  return nativeContext(context)
}

export function buildLeafCapabilities(
  extensions: ReadonlyArray<GroupExtension>,
  override?: LeafCapabilities,
): LeafCapabilities {
  if (override != null) return override
  const base = defaultLeafCapabilities()
  const types = new Set<number>([
    ...base.extensions,
    HUB_CONTROLLER_EXTENSION_TYPE,
    ...extensions.map((e) => e.type),
  ])
  return { ...base, extensions: [...types] }
}

function createDenyHolder(anchor?: GroupAnchor, options?: GroupOptions): DeviceDenyHolder {
  return {
    resolveControllerChain: options?.resolveControllerChain,
    crypto: options?.crypto,
    tokens: () => ({ held: new Map(), carried: tokenSetOf(options?.capabilityTokens ?? []) }),
    provider: () => EMPTY_DENY,
    leafLifetime: anchor?.controller == null ? undefined : (anchor.leafLifetime ?? 86_400),
    trustedGrantLifetime:
      anchor?.controller == null ? undefined : (anchor.trustedGrantLifetime ?? 2_592_000),
  }
}

export function ensureClientConfig(context: EngineContext): void {
  nativeContext(context).clientConfig ??= kumiaiClientConfig()
}

export type CloneEngineContextParams = {
  source: EngineContext
  anchor: GroupAnchor
  options?: GroupOptions
}

export function cloneEngineContext({
  source,
  anchor,
  options,
}: CloneEngineContextParams): EngineContext {
  const context: EngineContext =
    deviceDenyHolderFor(nativeContext(source)) == null
      ? ({
          ...nativeContext(source),
          authService: {
            batchSize: nativeContext(source).authService.batchSize,
            validateCredentialBatch: nativeContext(source).authService.validateCredentialBatch.bind(
              nativeContext(source).authService,
            ),
          },
        } as NativeContext)
      : createMLSContext({
          cipherSuite: nativeContext(source).cipherSuite,
          anchor,
          options: {
            resolveControllerChain: options?.resolveControllerChain,
            crypto: options?.crypto,
          },
        })
  const config = nativeContext(source).clientConfig
  if (config != null) nativeContext(context).clientConfig = copyClientConfig(config)
  nativeContext(context).externalPsks = structuredClone(nativeContext(source).externalPsks)

  return nativeContext(context)
}

export type DeriveEngineContextParams = {
  source: EngineContext
  anchor: GroupAnchor
  options?: GroupOptions
}

export function deriveEngineContext({
  source,
  anchor,
  options,
}: DeriveEngineContextParams): EngineContext {
  return createMLSContext({
    cipherSuite: nativeContext(source).cipherSuite,
    anchor,
    clientConfig: nativeContext(source).clientConfig,
    options,
  })
}

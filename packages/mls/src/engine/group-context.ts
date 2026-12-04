import type { CryptoOptions } from '@kokuin/token'
import {
  type ClientConfig,
  defaultKeyPackageEqualityConfig,
  defaultLifetimeConfig,
  defaultPaddingConfig,
} from 'ts-mls'

import type { GroupAnchor } from '../anchor.js'
import { denySetOf } from '../registry.js'
import type { GroupExtension, GroupOptions, LeafCapabilities, YieldOptions } from '../types.js'
import { createDIDAuthenticationService, type JudgingContext } from './authentication.js'
import { createEngineContext } from './context.js'
import { defaultLeafCapabilities } from './extensions.js'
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

export type DeviceDenyHolder = CryptoOptions &
  YieldOptions & {
    provider: () => ReadonlySet<string>
    judging?: () => JudgingContext
    leafLifetime?: number
    trustedGrantLifetime?: number
  }

const DENY_HOLDERS = new WeakMap<EngineContext, DeviceDenyHolder>()

export function deviceDenyHolderFor(context: EngineContext): DeviceDenyHolder | undefined {
  return DENY_HOLDERS.get(context)
}

export async function withJudging<T>(
  context: EngineContext,
  judging: JudgingContext,
  fn: (context: EngineContext) => Promise<T>,
): Promise<T> {
  const holder = deviceDenyHolderFor(context)
  if (holder == null) throw new Error('Missing judging holder')
  const registry = judging.registry
  const scopedHolder: DeviceDenyHolder = {
    ...holder,
    yield: judging.yield,
    provider: registry == null ? holder.provider : () => denySetOf(registry),
    judging: () => judging,
  }
  const scopedContext = { ...context, authService: authenticationFor(scopedHolder) }
  DENY_HOLDERS.set(scopedContext, scopedHolder)
  return fn(scopedContext)
}

function authenticationFor(holder: DeviceDenyHolder): EngineContext['authService'] {
  return createDIDAuthenticationService({
    get crypto() {
      return holder.crypto
    },
    get yield() {
      return holder.yield
    },
    deviceDenySet: () => holder.provider(),
    judging: () => holder.judging?.() ?? { stage: 'full', mode: 'admit' },
    mayKeepDeniedIssuer: () => holder.judging?.().mode === 'retain',
    leafLifetime: () => holder.leafLifetime,
    trustedGrantLifetime: () => holder.trustedGrantLifetime,
  })
}

export async function resolveMlsContext(
  options?: GroupOptions,
  anchor?: GroupAnchor,
): Promise<EngineContext> {
  const holder = createDenyHolder(anchor, options)
  const context = await createEngineContext({
    crypto: options?.crypto,
    ciphersuiteName: options?.ciphersuiteName,
    authService: authenticationFor(holder),
  })
  DENY_HOLDERS.set(context, holder)
  return context
}

export function createMlsContext(
  cipherSuite: EngineContext['cipherSuite'],
  anchor?: GroupAnchor,
  clientConfig?: ClientConfig,
  options?: CryptoOptions,
): EngineContext {
  const holder = createDenyHolder(anchor, options)
  const authService = authenticationFor(holder)
  const context = {
    cipherSuite,
    authService,
    clientConfig: clientConfig == null ? kumiaiClientConfig() : copyClientConfig(clientConfig),
  } as EngineContext
  DENY_HOLDERS.set(context, holder)
  return context
}

export function buildLeafCapabilities(
  extensions: ReadonlyArray<GroupExtension>,
  override?: LeafCapabilities,
): LeafCapabilities {
  if (override != null) return override
  const base = defaultLeafCapabilities()
  const types = new Set<number>([...base.extensions, ...extensions.map((e) => e.type)])
  return { ...base, extensions: [...types] }
}

function createDenyHolder(anchor?: GroupAnchor, options?: CryptoOptions): DeviceDenyHolder {
  return {
    crypto: options?.crypto,
    provider: () => EMPTY_DENY,
    leafLifetime: anchor?.controller == null ? undefined : (anchor.leafLifetime ?? 86_400),
    trustedGrantLifetime:
      anchor?.controller == null ? undefined : (anchor.trustedGrantLifetime ?? 2_592_000),
  }
}

export function ensureClientConfig(context: EngineContext): void {
  context.clientConfig ??= kumiaiClientConfig()
}

export function cloneEngineContext(
  source: EngineContext,
  anchor: GroupAnchor,
  options?: CryptoOptions,
): EngineContext {
  const context: EngineContext =
    deviceDenyHolderFor(source) == null
      ? {
          ...source,

          authService: {
            batchSize: source.authService.batchSize,
            validateCredentialBatch: source.authService.validateCredentialBatch.bind(
              source.authService,
            ),
          },
        }
      : createMlsContext(source.cipherSuite, anchor, undefined, {
          crypto: options?.crypto,
        })
  const config = source.clientConfig
  if (config != null) context.clientConfig = copyClientConfig(config)
  context.externalPsks = structuredClone(source.externalPsks)

  return context
}

export function deriveEngineContext(
  source: EngineContext,
  anchor: GroupAnchor,
  options?: CryptoOptions,
): EngineContext {
  return createMlsContext(source.cipherSuite, anchor, source.clientConfig, options)
}

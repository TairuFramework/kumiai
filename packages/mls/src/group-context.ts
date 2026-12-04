import type { CryptoOptions } from '@kokuin/token'
import {
  type Capabilities,
  type CiphersuiteName,
  type ClientConfig,
  defaultCapabilities,
  defaultKeyPackageEqualityConfig,
  defaultLifetimeConfig,
  defaultPaddingConfig,
  type GroupContextExtension,
  getCiphersuiteImpl,
  type KeyRetentionConfig,
  type MlsContext,
} from 'ts-mls'

import type { GroupAnchor } from './anchor.js'
import { createDIDAuthenticationService, type JudgingContext } from './authentication.js'
import { createNobleCryptoProvider } from './crypto.js'
import { denySetOf } from './registry.js'
import type { GroupOptions, YieldOptions } from './types.js'

const DEFAULT_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519' as const

const EMPTY_DENY: ReadonlySet<string> = new Set()

export const KUMIAI_KEY_RETENTION_CONFIG: Readonly<KeyRetentionConfig> = Object.freeze({
  retainKeysForGenerations: 256,
  retainKeysForEpochs: 1,
  maximumForwardRatchetSteps: 512,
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
    keyRetentionConfig: { ...KUMIAI_KEY_RETENTION_CONFIG },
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

const DENY_HOLDERS = new WeakMap<MlsContext, DeviceDenyHolder>()

export function deviceDenyHolderFor(context: MlsContext): DeviceDenyHolder | undefined {
  return DENY_HOLDERS.get(context)
}

export async function withJudging<T>(
  context: MlsContext,
  judging: JudgingContext,
  fn: (context: MlsContext) => Promise<T>,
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

function authenticationFor(holder: DeviceDenyHolder): MlsContext['authService'] {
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
): Promise<MlsContext> {
  const name = (options?.ciphersuiteName ?? DEFAULT_CIPHERSUITE) as CiphersuiteName
  const cipherSuite = await getCiphersuiteImpl(
    name,
    options?.cryptoProvider ?? createNobleCryptoProvider({ crypto: options?.crypto }),
  )
  return createMlsContext(cipherSuite, anchor, undefined, options)
}

export function createMlsContext(
  cipherSuite: MlsContext['cipherSuite'],
  anchor?: GroupAnchor,
  clientConfig?: ClientConfig,
  options?: CryptoOptions,
): MlsContext {
  const holder: DeviceDenyHolder = {
    crypto: options?.crypto,
    provider: () => EMPTY_DENY,
    leafLifetime: anchor?.controller == null ? undefined : (anchor.leafLifetime ?? 86_400),
    trustedGrantLifetime:
      anchor?.controller == null ? undefined : (anchor.trustedGrantLifetime ?? 2_592_000),
  }
  const authService = authenticationFor(holder)
  const context: MlsContext = {
    cipherSuite,
    authService,
    clientConfig: clientConfig == null ? kumiaiClientConfig() : copyClientConfig(clientConfig),
  }
  DENY_HOLDERS.set(context, holder)
  return context
}

export function buildLeafCapabilities(
  extensions: ReadonlyArray<GroupContextExtension>,
  override?: Capabilities,
): Capabilities {
  if (override != null) return override
  const base = defaultCapabilities()
  const types = new Set<number>([...base.extensions, ...extensions.map((e) => e.extensionType)])
  return { ...base, extensions: [...types] }
}

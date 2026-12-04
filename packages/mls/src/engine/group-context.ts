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

/**
 * The receive-side key retention every kumiai context carries, in place of ts-mls's
 * defaults (10 skipped keys, a 200-generation forward window).
 *
 * A member has ONE application sender ratchet per epoch, and a host can spend it across
 * several lanes a receiver drains independently (tunnel topics, a service lane, an app
 * log). After a reconnect one lane can hold a backlog of hundreds of frames while a single
 * newer frame on another lane opens first and moves the receiver's ratchet past them. Every
 * backlog frame whose skipped key was not retained can then never be opened: ts-mls throws
 * `Desired gen in the past`.
 *
 * - `retainGenerations: 256` — a sender that restores a persisted state advances
 *   past a lease of up to 64 generations it may have spent, which leaves that many skipped
 *   keys no frame will ever claim; the remaining 192 generations cover a cross-lane backlog.
 *   The window counts generations, not frames: in a group of three or more, a sender's
 *   frames to the other peers are generations this receiver skips and never claims, so they
 *   both fill the window and shorten the backlog it covers (one frame in `members - 1` is
 *   this receiver's). Each retained entry holds a suite-dependent key and nonce
 *   (16 and 12 bytes here), about 34 bytes encoded.
 * - `retainEpochs: 1` — the current epoch's tree and one past epoch's. A backlog
 *   sealed before the last commit is rare, and in a group of three or more every retained
 *   tree holds a full window per sender at steady state. Measured persisted receiver state
 *   in the three-member steady-state test is 38,619 bytes. That state is persisted on
 *   each receive advance, and ts-mls re-sorts a full window on every ratchet step.
 * - `maxForwardSteps: 512` — at least the retention, so the single newer frame
 *   that jumps past a full backlog still opens rather than being refused as too far ahead.
 *   A step is one KDF expansion, so the bound on a forged generation stays cheap.
 */
export const KUMIAI_KEY_RETENTION_CONFIG: Readonly<{
  retainGenerations: number
  retainEpochs: number
  maxForwardSteps: number
}> = Object.freeze({
  retainGenerations: 256,
  retainEpochs: 1,
  maxForwardSteps: 512,
})

/**
 * Whether a decrypt failed because the frame's generation fell out of the retained keys, or
 * the frame already opened once: no later state opens it either. ts-mls raises a bare
 * `ValidationError` with no code, so this matches the message.
 */
export function isGenerationExpired(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ValidationError' &&
    error.message === 'Desired gen in the past'
  )
}

/** A context's client config, with kumiai's key retention when none is given. */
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

/** Copy a client config without sharing its mutable parts with the source context. */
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

/** Late-bound provider of a context's device deny set, pointed at the live handle after construction. */
export type DeviceDenyHolder = CryptoOptions &
  YieldOptions & {
    provider: () => ReadonlySet<string>
    judging?: () => JudgingContext
    leafLifetime?: number
    trustedGrantLifetime?: number
  }

const DENY_HOLDERS = new WeakMap<EngineContext, DeviceDenyHolder>()

/** The deny holder for an internally built context, or undefined for others. */
export function deviceDenyHolderFor(context: EngineContext): DeviceDenyHolder | undefined {
  return DENY_HOLDERS.get(context)
}

/** Run with an isolated authentication service without changing the source context. */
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

/**
 * Build the leaf-node capabilities for a member joining or creating a group. RFC
 * 9420 requires a leaf to advertise every non-default GroupContext extension type
 * the group uses; derive that set from the group's extensions so it cannot desync.
 * A leaf advertising only defaults is rejected by ts-mls ("client does not support
 * every extension in the GroupContext"). An explicit `override` wins verbatim.
 */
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
          // External authentication is caller-owned behaviour, like the cipher suite and callbacks.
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

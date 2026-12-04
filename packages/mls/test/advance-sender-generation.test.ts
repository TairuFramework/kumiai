import { readFileSync } from 'node:fs'
import { randomIdentity } from '@kokuin/token'
import {
  type ClientConfig,
  type CryptoProvider,
  clientStateEncoder,
  createCommit,
  createProposal,
  decode,
  defaultKeyPackageEqualityConfig,
  defaultKeyRetentionConfig,
  defaultLifetimeConfig,
  defaultPaddingConfig,
  defaultProposalTypes,
  encode,
  type GenerationSecret,
  mlsMessageDecoder,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { parse, parseAllDocuments } from 'yaml'

import { createEngineContext } from '../src/engine/context.js'
import { nobleCryptoProvider } from '../src/engine/crypto.js'
import { expandWithLabel } from '../src/engine/sender-data.js'
import type { EngineContext, EngineState } from '../src/engine/state.js'
import { HandshakeWindowError } from '../src/errors.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
  removeMember,
} from '../src/group.js'
import { deriveGroup } from '../src/group-handle.js'
import {
  HandshakeReservationError,
  HandshakeWindowConfigError,
  proposeSelfRemoval,
} from '../src/index.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { Invite } from '../src/types.js'
import { createClientPolicyContext } from './fixtures/client-policy.js'
import {
  constructFromEngine,
  decodeEngine,
  encodeEngine,
  engineCheckpoint,
  engineContext,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'
import {
  agent,
  lowLevelWelcome,
  pipelineGroup,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

const utf8 = new TextEncoder()
const defaultClientConfig = {
  keyRetentionConfig: defaultKeyRetentionConfig,
  lifetimeConfig: defaultLifetimeConfig,
  keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
  paddingConfig: defaultPaddingConfig,
}

async function twoMemberGroup(groupID: string) {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const publish = (invite: Invite) => {
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  }

  const { group: created } = await createGroup({
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  publish(invite)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
  const added = await commitInvite({
    now: Date.now,
    group: created,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveLedgerEntries },
  })
  return { aliceGroup: added.newGroup, bobGroup }
}

/** An independent handle over a byte-for-byte copy of `group`'s persisted state. */
async function reload(group: GroupHandle, clientConfig?: ClientConfig): Promise<GroupHandle> {
  const checkpoint = decodeEngine(encodeEngine(engineCheckpoint(group)))
  if (checkpoint == null) throw new Error('state did not round-trip')
  if (clientConfig == null) {
    return restoreFromState({
      ...checkpoint,
      credential: group.credential,
      ledgerEntries: group.ledgerTokens,
    })
  }
  const restored = await constructFromEngine({
    ...checkpoint,
    credential: group.credential,
    context: await createClientPolicyContext({ clientConfig }),
  })
  await restored.applyLedgerEntries(group.ledgerTokens)
  return restored
}

test('test contexts and restored handles use an isolated supplied client configuration', async () => {
  const clientConfig = {
    ...defaultClientConfig,
    keyRetentionConfig: { ...defaultKeyRetentionConfig },
  }
  const { group } = await createGroup({
    now: Date.now,
    identity: randomIdentity(),
    groupID: 'configured-receiver',
  })
  const context = await createClientPolicyContext({ clientConfig })
  expect(context.clientConfig?.keyRetentionConfig).toEqual(defaultKeyRetentionConfig)
  const restored = await reload(group, clientConfig)
  expect(engineContext(restored).clientConfig?.keyRetentionConfig).toEqual(
    defaultKeyRetentionConfig,
  )
  clientConfig.keyRetentionConfig.maximumForwardRatchetSteps = 1
  expect(context.clientConfig?.keyRetentionConfig.maximumForwardRatchetSteps).toBe(200)
  expect(engineContext(group).clientConfig?.keyRetentionConfig.maximumForwardRatchetSteps).toBe(512)
  expect(engineContext(restored).clientConfig?.keyRetentionConfig.maximumForwardRatchetSteps).toBe(
    200,
  )
})

/** This member's own application ratchet, or undefined before its leaf secret is derived. */
function ownApplication(group: GroupHandle): GenerationSecret | undefined {
  const node = Number(group.ownLeafIndex) * 2
  return engineState(group).secretTree.leafNodes[node]?.application
}

/** The generation the next encrypt will use — the reading kubun's lease keeps. */
function senderGeneration(group: GroupHandle): number {
  return group.senderGeneration()
}

/** A sender whose leaf binding expired before the tree's clock — the lapse `encrypt` refuses. */
async function lapsedSender(): Promise<GroupHandle> {
  vi.spyOn(Date, 'now').mockReturnValue(100_000)
  const { group } = await pipelineGroup()
  const bob = agent(61)
  const first = await lowLevelWelcome(
    group,
    bob,
    await timedBinding({ identity: bob, iat: 90, exp: 99 }),
  )
  const carol = agent(71)
  const second = await lowLevelWelcome(
    first.author,
    carol,
    await timedBinding({ identity: carol, iat: 95, exp: 200 }),
  )
  await first.joined.processMessage({ message: second.message })
  return first.joined
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => null,
    (thrown: unknown) => thrown,
  )
  if (!(error instanceof Error)) throw new Error('expected a rejection')
  return error
}

/** Wraps the noble provider so a test can make `kdf.expand` throw at a chosen call. */
function faultyProvider() {
  const control = { failAt: -1, calls: 0, derived: [] as Array<Uint8Array> }
  const provider: CryptoProvider = {
    async getCiphersuiteImpl(id) {
      const suite = await nobleCryptoProvider.getCiphersuiteImpl(id)
      const kdf = suite.kdf
      return {
        ...suite,
        kdf: {
          size: kdf.size,
          extract: (salt, ikm) => kdf.extract(salt, ikm),
          expand: async (prk, info, length) => {
            if (control.failAt >= 0 && control.calls++ === control.failAt) {
              throw new Error('injected kdf failure')
            }
            const out = await kdf.expand(prk, info, length)
            if (control.failAt >= 0) control.derived.push(out)
            return out
          },
        },
      }
    },
  }
  return { control, provider }
}

async function emptyEncrypts(group: GroupHandle, count: number): Promise<void> {
  for (let i = 0; i < count; i++) await group.encrypt({ plaintext: new Uint8Array() })
}

describe('GroupHandle.advanceSenderGeneration', () => {
  test.each([
    { label: 'an already-derived leaf', warmup: 3 },
    { label: 'a leaf whose secret is not yet derived', warmup: 0 },
  ])('matches the same number of empty encrypts from $label', async ({ warmup }) => {
    const { aliceGroup, bobGroup } = await twoMemberGroup(`advance-equivalence-${warmup}`)
    // Bob is the sender: as a fresh joiner he has never derived his own leaf secret.
    await emptyEncrypts(bobGroup, warmup)
    if (warmup === 0) expect(ownApplication(bobGroup)).toBeUndefined()
    const start = senderGeneration(bobGroup)
    expect(start).toBe(warmup)
    const target = start + 57

    const advanced = await reload(bobGroup)
    const encrypted = await reload(bobGroup)
    const replaced = ownApplication(advanced)?.secret
    await advanced.advanceSenderGeneration({ target })
    await emptyEncrypts(encrypted, target - start)

    expect(senderGeneration(advanced)).toBe(target)
    // The whole persisted state, not only the ratchet: nothing else moved, and the chain
    // secret plus its retained-key map are exactly what the encrypts left behind.
    expect(encodeEngine(engineCheckpoint(advanced))).toEqual(
      encodeEngine(engineCheckpoint(encrypted)),
    )
    expect(advanced.epoch).toBe(bobGroup.epoch)
    // The spent chain secret is wiped, as encrypt wipes it.
    if (replaced != null) expect(replaced.every((byte) => byte === 0)).toBe(true)

    // Both now send at `target`, and a receiver at the pre-advance position opens each.
    const receiverA = await reload(aliceGroup)
    const receiverB = await reload(aliceGroup)
    const fromAdvanced = await receiverA.decrypt({
      message: await advanced.encrypt({ plaintext: utf8.encode('after') }),
    })
    const fromEncrypted = await receiverB.decrypt({
      message: await encrypted.encrypt({ plaintext: utf8.encode('after') }),
    })
    expect(new TextDecoder().decode(fromAdvanced.payload)).toBe('after')
    expect(new TextDecoder().decode(fromEncrypted.payload)).toBe('after')
    expect(encodeEngine(engineCheckpoint(advanced))).toEqual(
      encodeEngine(engineCheckpoint(encrypted)),
    )
  })

  test('is a no-op at or below the current generation', async () => {
    const { bobGroup } = await twoMemberGroup('advance-noop')
    // Not derived yet: advancing to 0 must not derive it.
    await bobGroup.advanceSenderGeneration({ target: 0 })
    expect(ownApplication(bobGroup)).toBeUndefined()

    await emptyEncrypts(bobGroup, 5)
    const before = encodeEngine(engineCheckpoint(bobGroup))
    await bobGroup.advanceSenderGeneration({ target: 5 })
    await bobGroup.advanceSenderGeneration({ target: 2 })
    await bobGroup.advanceSenderGeneration({ target: 0 })
    expect(encodeEngine(engineCheckpoint(bobGroup))).toEqual(before)
    expect(senderGeneration(bobGroup)).toBe(5)
  })

  test('refuses a target that is not a uint32 generation with one after it', async () => {
    const { bobGroup } = await twoMemberGroup('advance-range')
    for (const target of [-1, 1.5, Number.NaN, 0xffffffff, 2 ** 32]) {
      await expect(bobGroup.advanceSenderGeneration({ target })).rejects.toThrow(RangeError)
    }
    expect(ownApplication(bobGroup)).toBeUndefined()
  })

  test('maxSteps refuses a longer advance before taking any step', async () => {
    const { bobGroup } = await twoMemberGroup('advance-max-steps')
    // Underived leaf: the distance is measured from generation 0.
    await expect(bobGroup.advanceSenderGeneration({ target: 201, maxSteps: 200 })).rejects.toThrow(
      RangeError,
    )
    expect(ownApplication(bobGroup)).toBeUndefined()

    await emptyEncrypts(bobGroup, 3)
    const before = encodeEngine(engineCheckpoint(bobGroup))
    await expect(bobGroup.advanceSenderGeneration({ target: 204, maxSteps: 200 })).rejects.toThrow(
      RangeError,
    )
    for (const maxSteps of [-1, 1.5, Number.NaN]) {
      await expect(bobGroup.advanceSenderGeneration({ target: 10, maxSteps })).rejects.toThrow(
        RangeError,
      )
    }
    expect(encodeEngine(engineCheckpoint(bobGroup))).toEqual(before)

    await bobGroup.advanceSenderGeneration({ target: 203, maxSteps: 200 })
    expect(senderGeneration(bobGroup)).toBe(203)
    // No default cap: a stored high-water mark may sit far past every receiver.
    await bobGroup.advanceSenderGeneration({ target: 1203 })
    expect(senderGeneration(bobGroup)).toBe(1203)
  })

  test('a receiver accepts the first frame across the skipped gap', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('advance-gap')
    const before = await bobGroup.encrypt({ plaintext: utf8.encode('before') })
    expect(new TextDecoder().decode((await aliceGroup.decrypt({ message: before })).payload)).toBe(
      'before',
    )

    // 150 skipped generations: inside ts-mls's default 200-step receive window.
    await bobGroup.advanceSenderGeneration({ target: senderGeneration(bobGroup) + 150 })
    expect(senderGeneration(bobGroup)).toBe(151)
    const after = await aliceGroup.decrypt({
      message: await bobGroup.encrypt({ plaintext: utf8.encode('after') }),
    })
    expect(new TextDecoder().decode(after.payload)).toBe('after')
  })

  describe('refuses exactly where encrypt refuses', () => {
    afterEach(() => vi.restoreAllMocks())

    test.each([
      {
        label: 'removed from the group',
        setup: async () => {
          const { aliceGroup, bobGroup } = await twoMemberGroup('advance-refuse-removed')
          const removed = await removeMember({
            group: aliceGroup,
            leafIndex: bobGroup.ownLeafIndex,
          })
          await bobGroup.processMessage({ message: removed.commitMessage })
          expect(engineState(bobGroup).groupActiveState.kind).toBe('removedFromGroup')
          return bobGroup
        },
      },
      {
        label: 'holding unapplied proposals',
        setup: async () => {
          const { bobGroup } = await twoMemberGroup('advance-refuse-proposals')
          await proposeSelfRemoval(bobGroup)
          expect(bobGroup.pendingProposals()).not.toHaveLength(0)
          return bobGroup
        },
      },
      {
        label: 'suspended pending reinit',
        setup: async () => {
          const { bobGroup } = await twoMemberGroup('advance-refuse-suspended')
          const { groupContext } = engineState(bobGroup)
          return deriveGroup(bobGroup, {
            ...engineState(bobGroup),
            groupActiveState: {
              kind: 'suspendedPendingReinit',
              reinit: {
                groupId: groupContext.groupId,
                version: groupContext.version,
                cipherSuite: groupContext.cipherSuite,
                extensions: [],
              },
            },
          } as unknown as EngineState)
        },
      },
      { label: 'on a lapsed leaf', setup: lapsedSender },
    ])('when $label', async ({ setup }) => {
      const group = await setup()
      const before = encodeEngine(engineCheckpoint(group))
      const encryptError = await rejection(group.encrypt({ plaintext: new Uint8Array() }))
      expect(encodeEngine(engineCheckpoint(group))).toEqual(before)

      const advanceError = await rejection(
        group.advanceSenderGeneration({ target: senderGeneration(group) + 10 }),
      )
      expect(advanceError.constructor).toBe(encryptError.constructor)
      expect(advanceError.name).toBe(encryptError.name)
      expect(advanceError.message).toBe(encryptError.message)
      expect(encodeEngine(engineCheckpoint(group))).toEqual(before)
    })

    test('the mirrored send check matches the declared and locked ts-mls release', () => {
      const workspace: { catalog: Record<string, string> } = parse(
        readFileSync(new URL('../../../pnpm-workspace.yaml', import.meta.url), 'utf8'),
      )
      // pnpm stores its package-manager lock in a separate YAML document.
      const documents = parseAllDocuments(
        readFileSync(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8'),
      )
      for (const document of documents) {
        if (document.errors.length > 0) throw document.errors[0]
      }
      const projectLock = documents.find((document) => document.has('catalogs'))
      if (projectLock == null) throw new Error('missing project lock metadata')
      const lock: {
        catalogs: { default: Record<string, { specifier: string; version: string }> }
        importers: Record<
          string,
          Record<string, Record<string, { specifier: string; version: string }>>
        >
        packages: Record<string, unknown>
      } = projectLock.toJS()
      const version = '2.0.0'
      expect(workspace.catalog['ts-mls']).toBe(version)
      expect(lock.catalogs.default['ts-mls']).toEqual({ specifier: version, version })
      for (const [name, section] of [
        ['packages/mls', 'dependencies'],
        ['packages/mls-rpc', 'devDependencies'],
      ] as const) {
        const dependency = lock.importers[name]?.[section]?.['ts-mls']
        expect(dependency?.specifier).toBe('catalog:')
        expect(dependency?.version.split('(')[0]).toBe(version)
      }
      expect(lock.packages[`ts-mls@${version}`]).toBeDefined()
    })
  })

  describe('a KDF failure midway leaves the handle as it was', () => {
    test('zeroes every secret the loop derived on an already-derived leaf', async () => {
      const { aliceGroup, bobGroup } = await twoMemberGroup('advance-fault-derived')
      await emptyEncrypts(bobGroup, 2)
      const { control, provider } = faultyProvider()
      const checkpoint = decodeEngine(encodeEngine(engineCheckpoint(bobGroup)))
      if (checkpoint == null) throw new Error('state did not round-trip')
      const group = await constructFromEngine({
        ...checkpoint,
        credential: bobGroup.credential,
        ledger: bobGroup.ledger,
        context: await createEngineContext({
          engineProvider: provider,
          authService: engineContext(bobGroup).authService,
        }),
      })
      const chainSecret = ownApplication(group)?.secret.slice()
      const before = encodeEngine(engineCheckpoint(group))

      control.failAt = 5
      await expect(group.advanceSenderGeneration({ target: 40 })).rejects.toThrow(
        'injected kdf failure',
      )
      expect(control.derived).toHaveLength(5)
      for (const secret of control.derived) expect(secret.every((byte) => byte === 0)).toBe(true)
      expect(encodeEngine(engineCheckpoint(group))).toEqual(before)
      expect(ownApplication(group)?.secret).toEqual(chainSecret)

      control.failAt = -1
      const opened = await aliceGroup.decrypt({
        message: await group.encrypt({ plaintext: utf8.encode('still sends') }),
      })
      expect(new TextDecoder().decode(opened.payload)).toBe('still sends')
    })

    test('keeps the leaf underived when the failure follows its derivation', async () => {
      const { aliceGroup, bobGroup } = await twoMemberGroup('advance-fault-underived')
      const { control, provider } = faultyProvider()
      const checkpoint = decodeEngine(encodeEngine(engineCheckpoint(bobGroup)))
      if (checkpoint == null) throw new Error('state did not round-trip')
      const group = await constructFromEngine({
        ...checkpoint,
        credential: bobGroup.credential,
        ledger: bobGroup.ledger,
        context: await createEngineContext({
          engineProvider: provider,
          authService: engineContext(bobGroup).authService,
        }),
      })
      const before = encodeEngine(engineCheckpoint(group))

      const counting = faultyProvider()
      const twin = await constructFromEngine({
        ...(decodeEngine(before) ?? checkpoint),
        credential: bobGroup.credential,
        ledger: bobGroup.ledger,
        context: await createEngineContext({
          engineProvider: counting.provider,
          authService: engineContext(bobGroup).authService,
        }),
      })
      counting.control.failAt = Number.POSITIVE_INFINITY
      await twin.encrypt({ plaintext: new Uint8Array() })
      const encryptCalls = counting.control.calls

      control.failAt = encryptCalls + 5
      await expect(group.advanceSenderGeneration({ target: 400 })).rejects.toThrow(
        'injected kdf failure',
      )
      expect(ownApplication(group)).toBeUndefined()
      expect(encodeEngine(engineCheckpoint(group))).toEqual(before)
      const chain = control.derived.slice(encryptCalls)
      expect(chain).toHaveLength(5)
      for (const secret of chain) expect(secret.every((byte) => byte === 0)).toBe(true)

      control.failAt = -1
      const opened = await aliceGroup.decrypt({
        message: await group.encrypt({ plaintext: utf8.encode('still sends') }),
      })
      expect(new TextDecoder().decode(opened.payload)).toBe('still sends')
    })
  })

  test('costs hash steps, not encrypts', async () => {
    const steps = 500
    const rounds = 3
    const { bobGroup } = await twoMemberGroup('advance-cost')
    await emptyEncrypts(bobGroup, 1)
    const advanced = await reload(bobGroup)
    const encrypted = await reload(bobGroup)
    // Warm both paths so neither pays first-call JIT cost inside the timed region.
    await advanced.advanceSenderGeneration({ target: senderGeneration(advanced) + 10 })
    await emptyEncrypts(encrypted, 10)

    const median = (values: Array<number>): number =>
      values.sort((a, b) => a - b)[values.length >> 1] ?? Number.NaN
    const advanceMs: Array<number> = []
    const encryptMs: Array<number> = []
    for (let round = 0; round < rounds; round++) {
      let started = performance.now()
      await advanced.advanceSenderGeneration({ target: senderGeneration(advanced) + steps })
      advanceMs.push(performance.now() - started)
      started = performance.now()
      await emptyEncrypts(encrypted, steps)
      encryptMs.push(performance.now() - started)
    }

    expect(senderGeneration(advanced)).toBe(senderGeneration(encrypted))
    expect(median(encryptMs) / median(advanceMs)).toBeGreaterThanOrEqual(5)
  }, 60_000)
})

/** Read the encrypted wire sender-data independently of the handle's ratchet counter. */
async function framedGeneration(group: GroupHandle, frame: Uint8Array): Promise<number> {
  const message = decode(mlsMessageDecoder, frame)
  if (message?.wireformat !== wireformats.mls_private_message) throw new Error('not private')
  const pm = message.privateMessage
  const { cipherSuite } = engineContext(group)
  const sample = pm.ciphertext.subarray(0, cipherSuite.kdf.size)
  const secret = engineState(group).keySchedule.senderDataSecret
  const key = await expandWithLabel(
    engineContext(group) as EngineContext,
    secret,
    'key',
    sample,
    cipherSuite.hpke.keyLength,
  )
  const nonce = await expandWithLabel(
    engineContext(group) as EngineContext,
    secret,
    'nonce',
    sample,
    cipherSuite.hpke.nonceLength,
  )
  if (pm.groupId.length >= 64) throw new Error('fixture group ID too long')
  const aad = new Uint8Array(1 + pm.groupId.length + 9)
  aad[0] = pm.groupId.length
  aad.set(pm.groupId, 1)
  new DataView(aad.buffer).setBigUint64(1 + pm.groupId.length, pm.epoch)
  aad[aad.length - 1] = pm.contentType
  const opened = await cipherSuite.hpke.decryptAead(key, nonce, aad, pm.encryptedSenderData)
  return new DataView(opened.buffer, opened.byteOffset, opened.byteLength).getUint32(4)
}

describe('GroupHandle.reserveHandshakeGeneration', () => {
  test.each([-1, 0, 1])(
    'rejects an unusable configured window of %s with a typed error',
    async (window) => {
      const { bobGroup } = await twoMemberGroup(`invalid-handshake-window-${window}`)
      engineContext(bobGroup).clientConfig = {
        ...defaultClientConfig,
        keyRetentionConfig: { ...defaultKeyRetentionConfig, maximumForwardRatchetSteps: window },
      }
      const before = encodeEngine(engineCheckpoint(bobGroup))
      const error = await rejection(bobGroup.reserveHandshakeGeneration(() => {}))
      expect(error).toBeInstanceOf(HandshakeWindowConfigError)
      expect(encodeEngine(engineCheckpoint(bobGroup))).toEqual(before)
    },
  )

  test('a configured window of 20 allows ten framed attempts and refuses the eleventh', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('small-handshake-window')
    engineContext(bobGroup).clientConfig = {
      ...defaultClientConfig,
      keyRetentionConfig: { ...defaultKeyRetentionConfig, maximumForwardRatchetSteps: 20 },
    }
    let last: Uint8Array | undefined
    for (let generation = 1; generation <= 10; generation++) {
      await bobGroup.reserveHandshakeGeneration(() => {})
      const built = await createCommit({
        context: engineContext(bobGroup),
        state: engineState(bobGroup),
      })
      last = encode(mlsMessageEncoder, built.commit)
      expect(await framedGeneration(aliceGroup, last)).toBe(generation)
      await bobGroup.consumeHandshakeReservation(() => {})
    }
    await expect(bobGroup.reserveHandshakeGeneration(() => {})).rejects.toThrow(
      HandshakeWindowError,
    )
    if (last == null) throw new Error('missing last frame')
    await aliceGroup.processMessage({ message: last })
  })

  test('consuming a reservation after the epoch moves throws a typed error', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('stale-handshake-reservation')
    await bobGroup.reserveHandshakeGeneration(() => {})
    const built = await createCommit({
      context: engineContext(aliceGroup),
      state: engineState(aliceGroup),
    })
    await bobGroup.processMessage({ message: encode(mlsMessageEncoder, built.commit) })
    const before = encodeEngine(engineCheckpoint(bobGroup))
    const error = await rejection(bobGroup.consumeHandshakeReservation(() => {}))
    expect(error).toBeInstanceOf(HandshakeReservationError)
    expect(encodeEngine(engineCheckpoint(bobGroup))).toEqual(before)
  })

  test('refuses an already-advanced v1 checkpoint before restoring a handle', async () => {
    const { bobGroup } = await twoMemberGroup('advanced-unsupported-checkpoint')
    const advanced = await createProposal({
      context: engineContext(bobGroup),
      state: engineState(bobGroup),
      proposal: {
        proposalType: defaultProposalTypes.remove,
        remove: { removed: bobGroup.ownLeafIndex },
      },
    })
    const body = encode(clientStateEncoder, {
      ...engineState(bobGroup),
      secretTree: advanced.newState.secretTree,
    })
    const encoded = new Uint8Array([1, ...body])
    expect(() => decodeEngine(encoded)?.state).toThrow('Unsupported ClientState version: 1')
  })

  test.each([false, true])(
    'persists before framing, including after restore (derived: %s)',
    async (derived) => {
      const { aliceGroup, bobGroup } = await twoMemberGroup(`reserve-handshake-${derived}`)
      if (derived) await bobGroup.encrypt({ plaintext: utf8.encode('warmup') })
      const epoch = bobGroup.epoch
      const application = senderGeneration(bobGroup)
      const proposals = engineState(bobGroup).unappliedProposals
      let persisted = encodeEngine(engineCheckpoint(bobGroup))
      const frames: Array<Uint8Array> = []
      let current = bobGroup
      for (let attempt = 0; attempt < 2; attempt++) {
        await current.reserveHandshakeGeneration(async (handle) => {
          persisted = encodeEngine(engineCheckpoint(handle))
          expect(handle.epoch).toBe(epoch)
          expect(senderGeneration(handle)).toBe(application)
          if (attempt === 0) expect(engineState(handle).unappliedProposals).toBe(proposals)
        })
        const result = await createCommit({
          context: engineContext(current),
          state: engineState(current),
        })
        frames.push(encode(mlsMessageEncoder, result.commit))
        await current.consumeHandshakeReservation(async (handle) => {
          persisted = encodeEngine(engineCheckpoint(handle))
        })
        // Discard both the peer's pending commit and the live source handle.
        const checkpoint = decodeEngine(persisted)
        if (checkpoint == null) throw new Error('invalid state')
        current = await restoreFromState({
          ...checkpoint,
          credential: bobGroup.credential,
          ledgerEntries: bobGroup.ledgerTokens,
        })
      }
      const generations = await Promise.all(
        frames.map((frame) => framedGeneration(aliceGroup, frame)),
      )
      expect(generations).toEqual([1, 2])
      expect(current.epoch).toBe(epoch)
      // Skipping a failed attempt must still produce a commit a real receiver applies.
      await aliceGroup.processMessage({ message: frames[1] as Uint8Array })
      expect(aliceGroup.epoch).toBe(epoch + 1n)
    },
  )

  test('the pinned receiver accepts its exact forward window and rejects the next generation', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('receiver-forward-window')
    const otherReceiver = await reload(aliceGroup, defaultClientConfig)
    Object.freeze(engineContext(otherReceiver).clientConfig)
    // Pinned to ts-mls's defaults: a peer on a release before kumiai widened the window.
    const window = defaultKeyRetentionConfig.maximumForwardRatchetSteps
    expect(window).toBe(200)
    let state = engineState(bobGroup)
    for (let i = 0; i <= window + 1; i++) {
      if (i >= window) {
        const built = await createCommit({ context: engineContext(bobGroup), state })
        const frame = encode(mlsMessageEncoder, built.commit)
        expect(await framedGeneration(otherReceiver, frame)).toBe(i)
        if (i === window) await aliceGroup.processMessage({ message: frame })
        else
          await expect(otherReceiver.processMessage({ message: frame })).rejects.toThrow(
            'Desired generation too far in the future',
          )
      }
      // Only the ratchet is retained. These local proposals never enter the receiver's log.
      const advanced = await createProposal({
        context: engineContext(bobGroup),
        state,
        proposal: {
          proposalType: defaultProposalTypes.remove,
          remove: { removed: state.privatePath.leafIndex },
        },
      })
      state = { ...state, secretTree: advanced.newState.secretTree }
    }
  })

  test('non-framing failures reuse a durable reservation across restart', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('unused-reservation')
    let current = bobGroup
    let saved = encodeEngine(engineCheckpoint(current))
    for (let i = 0; i < defaultKeyRetentionConfig.maximumForwardRatchetSteps + 2; i++) {
      const proposals = engineState(current).unappliedProposals
      await current.reserveHandshakeGeneration((handle) => {
        saved = encodeEngine(engineCheckpoint(handle))
      })
      expect(engineState(current).unappliedProposals).toBe(proposals)
      expect(
        engineState(current).secretTree.leafNodes[Number(current.ownLeafIndex) * 2]?.handshake
          .generation,
      ).toBe(1)
      const checkpoint = decodeEngine(saved)
      if (checkpoint == null) throw new Error('missing saved state')
      current = await restoreFromState({
        ...checkpoint,
        credential: bobGroup.credential,
        ledgerEntries: bobGroup.ledgerTokens,
      })
    }
    const built = await createCommit({
      context: engineContext(current),
      state: engineState(current),
    })
    const frame = encode(mlsMessageEncoder, built.commit)
    expect(await framedGeneration(aliceGroup, frame)).toBe(1)
    const archived = built.newState.historicalReceiverData.get(current.epoch)
    expect(
      archived?.secretTree.leafNodes[Number(current.ownLeafIndex) * 2]?.handshake.generation,
    ).toBe(2)
    await aliceGroup.processMessage({ message: frame })
  })

  test('the last allowed real frame opens and the next reservation hits the window gate', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('handshake-window')
    const limit = Math.floor(defaultKeyRetentionConfig.maximumForwardRatchetSteps / 2)
    let last: Uint8Array | undefined
    let accepted: GroupHandle | undefined
    for (let i = 1; i <= limit; i++) {
      await bobGroup.reserveHandshakeGeneration(async () => {})
      const built = await createCommit({
        context: engineContext(bobGroup),
        state: engineState(bobGroup),
      })
      last = encode(mlsMessageEncoder, built.commit)
      accepted = await deriveGroup(bobGroup, built.newState as EngineState)
      expect(await framedGeneration(aliceGroup, last)).toBe(i)
      await bobGroup.consumeHandshakeReservation(async () => {})
    }
    const before = encodeEngine(engineCheckpoint(bobGroup))
    await expect(bobGroup.reserveHandshakeGeneration(async () => {})).rejects.toThrow(
      HandshakeWindowError,
    )
    expect(encodeEngine(engineCheckpoint(bobGroup))).toEqual(before)
    if (last == null) throw new Error('missing last frame')
    await aliceGroup.processMessage({ message: last })
    expect(aliceGroup.epoch).toBe(bobGroup.epoch + 1n)
    if (accepted == null) throw new Error('missing accepted state')
    await accepted.reserveHandshakeGeneration(async () => {})
    const next = await createCommit({
      context: engineContext(accepted),
      state: engineState(accepted),
    })
    expect(await framedGeneration(aliceGroup, encode(mlsMessageEncoder, next.commit))).toBe(1)
  })

  test('failed reservation persistence wipes fresh consumed secrets without wiping the prior tree', async () => {
    const { bobGroup } = await twoMemberGroup('reservation-wipe')
    const counting = faultyProvider()
    const checkpoint = decodeEngine(encodeEngine(engineCheckpoint(bobGroup)))
    if (checkpoint == null) throw new Error('missing state')
    const current = await constructFromEngine({
      ...checkpoint,
      credential: bobGroup.credential,
      ledger: bobGroup.ledger,
      context: await createEngineContext({
        engineProvider: counting.provider,
        authService: engineContext(bobGroup).authService,
      }),
    })
    counting.control.failAt = Number.MAX_SAFE_INTEGER
    const held = new Set(Object.values(engineState(current).secretTree.intermediateNodes))
    await expect(
      current.reserveHandshakeGeneration(async () => {
        throw new Error('disk failed')
      }),
    ).rejects.toThrow('disk failed')
    expect(counting.control.derived.length).toBeGreaterThan(0)
    const treeSecrets = counting.control.derived.filter((secret) => secret.length === 32)
    const consumedKey = counting.control.derived.find((secret) => secret.length === 16)
    expect(treeSecrets.every((secret) => secret.every((byte) => byte === 0))).toBe(true)
    expect(consumedKey?.every((byte) => byte === 0)).toBe(true)
    expect([...held].every((secret) => secret.some((byte) => byte !== 0))).toBe(true)
  })

  test('a failed persist leaves source state and secrets intact and can retry', async () => {
    const { bobGroup } = await twoMemberGroup('reserve-handshake-failure')
    const before = encodeEngine(engineCheckpoint(bobGroup))
    await expect(
      bobGroup.reserveHandshakeGeneration(async () => {
        throw new Error('disk failed')
      }),
    ).rejects.toThrow('disk failed')
    expect(encodeEngine(engineCheckpoint(bobGroup))).toEqual(before)
    await bobGroup.reserveHandshakeGeneration(async () => {})
    const firstSecret =
      engineState(bobGroup).secretTree.leafNodes[Number(bobGroup.ownLeafIndex) * 2]?.handshake
        .secret
    await bobGroup.consumeHandshakeReservation(async () => {})
    const after = encodeEngine(engineCheckpoint(bobGroup))
    await expect(
      bobGroup.reserveHandshakeGeneration(async () => {
        throw new Error('disk failed')
      }),
    ).rejects.toThrow('disk failed')
    expect(encodeEngine(engineCheckpoint(bobGroup))).toEqual(after)
    expect(firstSecret?.some((byte) => byte !== 0)).toBe(true)
    await bobGroup.reserveHandshakeGeneration(async () => {})
    expect(firstSecret?.every((byte) => byte === 0)).toBe(true)
  })

  test('preserves pending proposals rather than imposing the application send gate', async () => {
    const { bobGroup } = await twoMemberGroup('reserve-with-proposals')
    await proposeSelfRemoval(bobGroup)
    const proposals = engineState(bobGroup).unappliedProposals
    await bobGroup.reserveHandshakeGeneration(async () => {})
    expect(engineState(bobGroup).unappliedProposals).toBe(proposals)
    expect(Object.keys(proposals)).not.toHaveLength(0)
  })
})

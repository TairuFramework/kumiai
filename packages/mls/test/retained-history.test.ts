import { type ControllerLog, createReset, digestOf, type SignedEvent } from '@kokuin/controller'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import {
  controllerLogDelta,
  effectiveAuthorityOf,
  prefixRelation,
  publishControllerLog,
  registryForLog,
} from '../src/index.js'
import { fixtureLookup, rememberToken } from './fixtures/capability-tokens.js'
import { rotateChain } from './fixtures/controller-chain.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import { leafCapabilityFixture } from './fixtures/leaf-capability.js'
import { controllerSeed } from './fixtures/lifecycle-ledger.js'
import { agent, controllerID, inception, pipelineGroup } from './fixtures/lifecycle-pipeline.js'

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function logOf(chain: Array<SignedEvent>): ControllerLog {
  return { chain, events: [] }
}

async function resetHistory() {
  const options = { seed: controllerSeed, profile: 0, did: controllerID }
  const old = await rotateChain({ ...options, chain: [inception] })
  const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
  return { options, old, reset }
}

test.each([false, true])(
  'a post-reset delta excludes retained history and publishes once with recorded history %s',
  async (retainRecorded) => {
    const { options, old, reset } = await resetHistory()
    const chain = retainRecorded ? [inception, old, reset] : [inception, reset]
    const { group } = await pipelineGroup({ controllerLog: logOf(chain) })
    const next = await rotateChain({
      ...options,
      chain: [inception, reset],
    })
    const log = logOf([inception, old, reset, next])
    expect(await controllerLogDelta({ group, log })).toEqual(logOf([next]))
    const published = await publishControllerLog({ identity: identityForGroup(group), group, log })
    if (published == null) throw new Error('Missing published delta')
    expect(
      await publishControllerLog({
        identity: identityForGroup(published.newGroup),
        group: published.newGroup,
        log,
      }),
    ).toBeNull()
    expect(
      published.newGroup.registry.controllers.get(controllerID)?.recordedLog?.chain.at(-1)?.event,
    ).toEqual(next.event)
    expect(
      published.newGroup.registry.controllers
        .get(controllerID)
        ?.recordedLog?.chain.map(({ event }) => digestOf(event)),
    ).toEqual([inception, reset, next].map(({ event }) => digestOf(event)))
  },
)

test.each([false, true])(
  'post-reset authority tolerates retained history with prefix history %s',
  async (retainPrefix) => {
    const { old, reset } = await resetHistory()
    const f = await leafCapabilityFixture()
    const registry = await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: controllerID,
      log: logOf([inception, old, reset]),
    })
    const authority = await effectiveAuthorityOf({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      leaf: {
        did: f.trusted.id,
        leafKey: f.trusted.writeKey.publicKey,
        binding: {
          id: controllerID,
          head: fixtureHead(retainPrefix ? [inception, old, reset] : [inception, reset]),
          capabilityDigest: rememberToken(f.parent),
        },
      },
      registry,
      controller: controllerID,
    })
    expect(authority).toEqual({
      root: { kind: 'root', controller: controllerID },
      slot: 'capability',
    })
  },
)

test('authority refuses a binding ending at a pre-reset rotation', async () => {
  const { old, reset } = await resetHistory()
  const f = await leafCapabilityFixture()
  const seeded = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: controllerID,
    log: logOf([inception, old, reset]),
  })
  const registry = { ...seeded, controllers: new Map(seeded.controllers) }
  const projection = registry.controllers.get(controllerID)
  if (projection == null) throw new Error('Missing controller projection')
  registry.controllers.set(controllerID, {
    ...projection,
    recordedLog: logOf([inception, old, reset]),
  })
  expect(
    await effectiveAuthorityOf({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      leaf: {
        did: f.trusted.id,
        leafKey: f.trusted.writeKey.publicKey,
        binding: {
          id: controllerID,
          head: fixtureHead([inception, old]),
          capabilityDigest: rememberToken(f.parent),
        },
      },
      registry,
      controller: controllerID,
    }),
  ).toEqual({ status: 'unavailable' })
})

test('a prefix ending before a reset stays forked when its history is retained', async () => {
  const { old, reset } = await resetHistory()
  expect(
    prefixRelation({
      recorded: logOf([inception, old, reset]),
      prefix: [inception, old],
    }),
  ).toBe('forked')
})

test('a genuine fork in the current generation stays refused', async () => {
  const { options, old, reset } = await resetHistory()
  const next = await rotateChain({ ...options, chain: [inception, reset] })
  const fork = await rotateChain({
    ...options,
    chain: [inception, reset],
    deny: [(await agent(61)).id],
  })
  expect(digestOf(next.event)).not.toBe(digestOf(fork.event))
  const recorded = logOf([inception, old, reset, next])
  const { group } = await pipelineGroup({ controllerLog: recorded })
  const log = logOf([inception, reset, fork])
  await expect(controllerLogDelta({ group, log })).rejects.toMatchObject({ detail: 'detached' })
  expect(prefixRelation({ recorded, prefix: log.chain })).toBe('forked')
})

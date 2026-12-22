import { deriveNodeID } from '@kumiai/hub-chain'
import type { HubStore } from '@kumiai/hub-protocol'
import { StaleViewError } from '@kumiai/hub-protocol'
import { fromB64U, toB64 } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import type { CreateHandlersParams } from '../src/handlers.js'
import { createHandlers } from '../src/handlers.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { HubClientRegistry } from '../src/registry.js'
import { createTopicPolicy } from '../src/topic-policy.js'
import {
  chainBytes,
  chainID,
  child,
  childID,
  commitTopic,
  DID,
  genesis,
  genesisKey,
  key,
  memberTag,
  memberTopic,
  NOW,
  proof,
  rendezvous,
  rendezvousTopic,
  root,
  rootBytes,
  rotation,
  SERVER,
  signed,
  WITNESS,
} from './fixtures/chain.js'

function context(param: Record<string, unknown>, did = DID): never {
  return { param, message: { payload: { iss: did } } } as never
}

async function setup(overrides: Partial<CreateHandlersParams> = {}) {
  const store = overrides.store ?? createMemoryStore()
  const registry = overrides.registry ?? new HubClientRegistry()
  const handlers = createHandlers({
    store,
    registry,
    serverDID: SERVER,
    now: () => NOW,
    ...overrides,
  })
  await handlers['hub/v1/chain/register'](
    context(
      { genesisKey: toB64(genesisKey.publicKey), genesis: toB64(genesis()) },
      overrides.rateLimits == null ? DID : 'did:key:registrar',
    ),
  )
  const prove = (bytes = proof(), did = DID) =>
    handlers['hub/v1/chain/prove'](context({ proof: toB64(bytes) }, did))
  const publish = (extra: Record<string, unknown> = {}) =>
    handlers['hub/v1/publish'](
      context({
        topicID: commitTopic,
        payload: toB64(child.publicKey),
        rotation: toB64(rotation()),
        publishID: 'rotation-1',
        expectedHead: null,
        ...extra,
      }),
    )
  return { store, registry, handlers, prove, publish }
}

function policyFor(store: HubStore, authorize?: CreateHandlersParams['authorize']) {
  const reportStoreError = vi.fn()
  const policy = createTopicPolicy({
    store,
    registry: new HubClientRegistry(),
    serverDID: SERVER,
    now: () => NOW,
    authorize,
    reportStoreError,
  })
  return { policy, reportStoreError }
}

test.each([true, false, { allow: false }])(
  'unbound wake follows the uncached hook: %j',
  async (decision) => {
    const authorize = vi.fn(() => decision)
    const { policy } = policyFor(createMemoryStore(), authorize)
    const params = { did: DID, topicID: 'unbound', sequenceID: '1' }
    for (let i = 0; i < 2; i++) expect(await policy.canWake(params)).toBe(decision === true)
    expect(authorize.mock.calls).toEqual([
      [{ action: 'receive/deliver', did: DID, topicID: 'unbound' }],
      [{ action: 'receive/deliver', did: DID, topicID: 'unbound' }],
    ])
  },
)

test('unbound wake allows with an explicit hook and reports a thrown hook', async () => {
  const params = { did: DID, topicID: 'unbound', sequenceID: '1' }
  expect(await policyFor(createMemoryStore(), () => true).policy.canWake(params)).toBe(true)
  const error = new Error('hook failed')
  const { policy, reportStoreError } = policyFor(createMemoryStore(), () => {
    throw error
  })
  expect(await policy.canWake(params)).toBe(false)
  expect(reportStoreError).toHaveBeenCalledWith({ method: 'wake', did: DID, error })
})

test.each(['exact', 'parent', 'sibling', 'none'] as const)(
  'member wake requires the exact epoch proof: %s',
  async (kind) => {
    const { store, handlers, prove, publish } = await setup()
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    const accepted = await publish()
    const sibling = key(12)
    if (kind === 'sibling')
      await publish({
        publishID: 'sibling',
        expectedHead: accepted.sequenceID,
        rotation: toB64(
          rotation({
            childKey: sibling.publicKey,
            publishID: 'sibling',
            expectedHead: accepted.sequenceID,
          }),
        ),
      })
    if (kind !== 'none')
      await prove(
        proof(
          {
            requesterDID: WITNESS,
            node:
              kind === 'parent'
                ? rootBytes
                : deriveNodeID({
                    chainID: chainBytes,
                    publicKey: kind === 'sibling' ? sibling.publicKey : child.publicKey,
                  }),
          },
          kind === 'parent' ? root : kind === 'sibling' ? sibling : child,
        ),
        WITNESS,
      )
    await store.subscribe({
      subscriberDID: WITNESS,
      topicID: memberTopic,
      chain: { chainID, kind: 'member' },
    })
    await prove(proof({ node: fromB64U(childID) }, child))
    const { sequenceID } = await handlers['hub/v1/publish'](
      context({ topicID: memberTopic, node: childID, payload: toB64(child.publicKey) }),
    )
    expect(
      await policyFor(store).policy.canWake({ did: WITNESS, topicID: memberTopic, sequenceID }),
    ).toBe(kind === 'exact')
  },
)

test.each(['rendezvous', 'epoch', 'none'] as const)(
  'rendezvous wake requires a proof: %s',
  async (kind) => {
    const { store, handlers, prove } = await setup()
    await prove()
    if (kind !== 'none')
      await prove(
        kind === 'epoch'
          ? proof({ requesterDID: WITNESS })
          : signed(
              {
                kind: 'rendezvousProof',
                chainID: chainBytes,
                audience: SERVER,
                requesterDID: WITNESS,
                issuedAt: NOW,
              },
              rendezvous,
            ),
        WITNESS,
      )
    await store.subscribe({
      subscriberDID: WITNESS,
      topicID: rendezvousTopic,
      chain: { chainID, kind: 'rendezvous' },
    })
    const { sequenceID } = await handlers['hub/v1/publish'](
      context({ topicID: rendezvousTopic, payload: toB64(root.publicKey) }),
    )
    expect(
      await policyFor(store).policy.canWake({ did: WITNESS, topicID: rendezvousTopic, sequenceID }),
    ).toBe(kind !== 'none')
  },
)

test.each([2, 3])('wake retries stale reads at most three times: %s', async (staleCount) => {
  const { store, handlers, prove } = await setup()
  await prove()
  await prove(proof({ requesterDID: WITNESS }), WITNESS)
  await store.subscribe({
    subscriberDID: WITNESS,
    topicID: rendezvousTopic,
    chain: { chainID, kind: 'rendezvous' },
  })
  const { sequenceID } = await handlers['hub/v1/publish'](
    context({ topicID: rendezvousTopic, payload: toB64(root.publicKey) }),
  )
  const fetchPending = store.fetchPending.bind(store)
  let calls = 0
  vi.spyOn(store, 'fetchPending').mockImplementation((params) => {
    if (calls++ < staleCount) throw new StaleViewError('changed')
    return fetchPending(params)
  })
  const { policy, reportStoreError } = policyFor(store)
  const read = vi.spyOn(policy.chain, 'authorizeRead')
  expect(await policy.canWake({ did: WITNESS, topicID: rendezvousTopic, sequenceID })).toBe(
    staleCount === 2,
  )
  expect(reportStoreError).toHaveBeenCalledTimes(staleCount)
  expect(read).toHaveBeenCalledTimes(3)
})

test('an acknowledged bound frame cannot wake', async () => {
  const { store, handlers, prove } = await setup()
  await prove()
  await prove(proof({ requesterDID: WITNESS }), WITNESS)
  await store.subscribe({
    subscriberDID: WITNESS,
    topicID: rendezvousTopic,
    chain: { chainID, kind: 'rendezvous' },
  })
  const { sequenceID } = await handlers['hub/v1/publish'](
    context({ topicID: rendezvousTopic, payload: toB64(root.publicKey) }),
  )
  const { policy } = policyFor(store)
  const params = { did: WITNESS, topicID: rendezvousTopic, sequenceID }
  expect(await policy.canWake(params)).toBe(true)
  await handlers['hub/v1/publish'](
    context({ topicID: rendezvousTopic, payload: toB64(child.publicKey) }),
  )
  await store.ack({ recipientDID: WITNESS, sequenceIDs: [sequenceID] })
  expect(await policy.canWake(params)).toBe(false)
})

test.each(['authorizeRead', 'fetchPending'] as const)(
  'wake reports a failed %s and refuses',
  async (method) => {
    const { store, handlers, prove } = await setup()
    await prove()
    await prove(proof({ requesterDID: WITNESS }), WITNESS)
    await store.subscribe({
      subscriberDID: WITNESS,
      topicID: rendezvousTopic,
      chain: { chainID, kind: 'rendezvous' },
    })
    const { sequenceID } = await handlers['hub/v1/publish'](
      context({ topicID: rendezvousTopic, payload: toB64(root.publicKey) }),
    )
    const { policy, reportStoreError } = policyFor(store)
    const error = new Error('read failed')
    if (method === 'authorizeRead') vi.spyOn(policy.chain, 'authorizeRead').mockRejectedValue(error)
    else vi.spyOn(store, 'fetchPending').mockRejectedValue(error)
    expect(await policy.canWake({ did: WITNESS, topicID: rendezvousTopic, sequenceID })).toBe(false)
    expect(reportStoreError).toHaveBeenCalledExactlyOnceWith({
      method: 'wake',
      did: WITNESS,
      error,
    })
  },
)

test('commit wake checks the pending frame', async () => {
  const { store, prove, publish } = await setup()
  await prove()
  await prove(proof({ requesterDID: WITNESS }), WITNESS)
  await store.subscribe({
    subscriberDID: WITNESS,
    topicID: commitTopic,
    chain: { chainID, kind: 'commit' },
  })
  const { sequenceID } = await publish()
  expect(
    await policyFor(store).policy.canWake({ did: WITNESS, topicID: commitTopic, sequenceID }),
  ).toBe(true)
})

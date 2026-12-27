import * as hubChain from '@kumiai/hub-chain'
import * as mls from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { commitTopic, rendezvousTopic } from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import {
  type CreateHubAnchoredGroupParams,
  createHubAnchoredGroupCreator,
} from '../src/hub-group-create.js'

const controller = hubChain.hubKeyPairFromSeed(new Uint8Array(32).fill(8))

afterEach(() => vi.restoreAllMocks())

async function fixture() {
  const order: Array<string> = []
  const seeds: Array<Uint8Array> = []
  const fetch = vi.fn<typeof globalThis.fetch>()
  const create = createHubAnchoredGroupCreator(
    createRuntime({
      fetch,
      getRandomValues(array) {
        const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
        bytes.fill(7)
        seeds.push(bytes)
        return array
      },
    }),
  )
  let stored: Uint8Array | null = null
  const identity = await randomDeviceIdentity()
  const params: CreateHubAnchoredGroupParams = {
    identity,
    groupID: 'private-creator',
    now: Date.now,
    controllerSigner: {
      controllerKey: vi.fn(async () => {
        order.push('controllerKey')
        return { alg: 'Ed25519' as const, bytes: controller.publicKey }
      }),
      signController: vi.fn(async () => null),
    },
    registrationStore: {
      get: async () => stored?.slice() ?? null,
      put: vi.fn(async (bytes) => {
        order.push('registration.put')
        stored = bytes.slice()
      }),
      clear: vi.fn(async () => {
        stored = null
      }),
    },
    persist: vi.fn(async () => {
      order.push('persist')
      expect(seeds).toHaveLength(1)
      expect(seeds[0]?.every((byte) => byte === 0)).toBe(true)
    }),
  }
  return { create, params, identity, order, seeds, fetch, stored: () => stored }
}

test('creation stores signed genesis before durable MLS persistence', async () => {
  const f = await fixture()
  const putEntered = defer<void>()
  const releasePut = defer<void>()
  const persistEntered = defer<void>()
  const releasePersist = defer<void>()
  const put = f.params.registrationStore.put
  f.params.registrationStore.put = async (bytes) => {
    await put(bytes)
    putEntered.resolve()
    await releasePut.promise
  }
  const persist = f.params.persist
  f.params.persist = async (result) => {
    await persist(result)
    persistEntered.resolve()
    await releasePersist.promise
  }
  let returned = false
  const creating = f.create(f.params).then((result) => {
    returned = true
    return result
  })
  await Promise.race([
    putEntered.promise,
    creating.then(() => {
      throw new Error('Returned before registration put')
    }),
  ])
  expect(f.order).toEqual(['controllerKey', 'registration.put'])
  expect(returned).toBe(false)
  releasePut.resolve()
  await persistEntered.promise
  expect(f.order).toEqual(['controllerKey', 'registration.put', 'persist'])
  expect(returned).toBe(false)
  releasePersist.resolve()
  const { group } = await creating
  const anchor = mls.readHubAnchorKeys(group.anchor)
  expect(anchor).not.toBeNull()
  const bytes = f.stored()
  if (anchor == null || bytes == null) throw new Error('Missing durable genesis')
  const genesis = hubChain.verifyHubStatement({
    signed: hubChain.decodeSignedHubStatement(bytes),
    publicKey: anchor.genesisKey,
    kind: 'genesis',
  })
  const epoch = await mls.deriveHubEpochKey({ handle: group })
  const recovery = await group.deriveRecoverySecret()
  const rendezvous = hubChain.deriveRendezvousKeyPair(recovery)
  try {
    expect(genesis).toEqual({
      kind: 'genesis',
      chainID: hubChain.deriveChainID(anchor.genesisKey),
      initialControllerKey: controller.publicKey,
      rootEpoch: Number(group.epoch),
      rootKey: epoch.publicKey,
      rendezvousKey: rendezvous.publicKey,
      commitTag: commitTopic(recovery),
      rendezvousTag: rendezvousTopic(recovery),
    })
    expect(anchor.initialControllerKey).toEqual(controller.publicKey)
    const signerRequest = vi.mocked(f.params.controllerSigner.controllerKey).mock.calls[0]?.[0]
    expect(signerRequest?.genesisKey).toEqual({ alg: 'Ed25519', bytes: anchor.genesisKey })
    expect(Object.keys(signerRequest ?? {})).toEqual(['genesisKey'])
    expect(f.params.controllerSigner.signController).not.toHaveBeenCalled()
  } finally {
    epoch.secretKey.fill(0)
    recovery.fill(0)
    rendezvous.secretKey.fill(0)
  }
})

const failures = [
  'controller lookup',
  'MLS build',
  'signing',
  'put not landed',
  'put landed rejected',
  'before persist',
  'during persist',
  'persist landed rejected',
] as const

test.each(failures)(
  'creation failures never publish or discard uncertain persistence',
  async (failure) => {
    const f = await fixture()
    const anchorApp = { original: [true, null] }
    f.params.anchorApp = anchorApp
    const error = new Error(failure)
    let persisted: mls.CreateGroupResult | null = null
    const build = vi.spyOn(mls, 'createGroup')
    const signing = vi.spyOn(hubChain, 'signHubStatement')
    if (failure === 'controller lookup') {
      f.params.controllerSigner.controllerKey = vi.fn(async () => {
        throw error
      })
    } else if (failure === 'MLS build') {
      build.mockRejectedValueOnce(error)
    } else if (failure === 'signing') {
      signing.mockImplementationOnce(() => {
        throw error
      })
    } else if (failure.startsWith('put')) {
      const put = f.params.registrationStore.put
      f.params.registrationStore.put = vi.fn(async (bytes) => {
        if (failure === 'put landed rejected') await put(bytes)
        throw error
      })
    } else {
      f.params.persist = vi.fn(async (result) => {
        expect(f.stored()).not.toBeNull()
        expect(result.group.anchor.app).toEqual(anchorApp)
        if (failure === 'during persist') await Promise.resolve()
        if (failure === 'persist landed rejected') persisted = result
        throw error
      })
    }
    await expect(f.create(f.params)).rejects.toBe(error)
    const registerCalls = f.fetch.mock.calls.length
    expect(registerCalls).toBe(0)
    expect(f.params.registrationStore.clear).not.toHaveBeenCalled()
    expect(build.mock.calls.length).toBe(failure === 'controller lookup' ? 0 : 1)
    if (
      [
        'controller lookup',
        'MLS build',
        'signing',
        'put not landed',
        'put landed rejected',
      ].includes(failure)
    ) {
      expect(f.params.persist).not.toHaveBeenCalled()
    } else {
      expect(f.params.persist).toHaveBeenCalledTimes(1)
    }
    expect(f.stored() !== null).toBe(
      [
        'put landed rejected',
        'before persist',
        'during persist',
        'persist landed rejected',
      ].includes(failure),
    )
    expect(persisted !== null).toBe(failure === 'persist landed rejected')
    if (persisted != null)
      expect((persisted as mls.CreateGroupResult).group.anchor.app).toEqual(anchorApp)
    expect(f.seeds).toHaveLength(1)
    expect(f.seeds[0]?.every((byte) => byte === 0)).toBe(true)
  },
)

test('creator erases ephemeral secrets on every exit', async () => {
  const f = await fixture()
  await f.create(f.params)
  const retainedSeed = f.seeds[0]
  expect(retainedSeed?.every((byte) => byte === 0)).toBe(true)
  expect(f.params.persist).toHaveBeenCalledTimes(1)
})

test('anchored creation forwards anchorApp before registration and prepare', async () => {
  const f = await fixture()
  const anchorApp = { kind: 'anchored', nested: [1, null] }
  const prepare = vi.fn(async (created: mls.CreateGroupResult) => {
    expect(f.stored()).toBeNull()
    expect(created.group.anchor.app).toEqual(anchorApp)
    return created
  })
  const persist = f.params.persist
  f.params.persist = async (created) => {
    expect(f.stored()).not.toBeNull()
    expect(created.group.anchor.app).toEqual(anchorApp)
    await persist(created)
  }
  const result = await f.create({ ...f.params, anchorApp, prepare })
  expect(result.group.anchor.app).toEqual(anchorApp)
  expect(prepare).toHaveBeenCalledOnce()
})

test('creator rejects conflicting anchor extensions and controller keys', async () => {
  for (const invalid of [
    { alg: 'Ed25519', bytes: new Uint8Array(31) },
    { alg: 'Ed25519', bytes: new Uint8Array(32) },
    { alg: JSON.parse('"unsupported"'), bytes: controller.publicKey },
  ]) {
    const f = await fixture()
    f.params.controllerSigner.controllerKey = vi.fn(async () => ({
      alg: invalid.alg,
      bytes: invalid.bytes,
    }))
    const build = vi.spyOn(mls, 'createGroup')
    await expect(f.create(f.params)).rejects.toThrow()
    expect(build).not.toHaveBeenCalled()
    expect(f.params.registrationStore.put).not.toHaveBeenCalled()
    const persistCalls = vi.mocked(f.params.persist).mock.calls.length
    expect(persistCalls).toBe(0)
    expect(f.seeds[0]?.every((byte) => byte === 0)).toBe(true)
    build.mockRestore()
  }
  const f = await fixture()
  f.params.extensions = [
    mls.buildGroupAnchorExtension({
      creatorDID: f.params.identity.id,
      version: 1,
      hubGenesis: 'conflicting',
    }),
  ]
  await expect(f.create(f.params)).rejects.toThrow('hub keys must match')
  expect(f.params.registrationStore.put).not.toHaveBeenCalled()
  expect(f.params.persist).not.toHaveBeenCalled()
  expect(f.seeds[0]?.every((byte) => byte === 0)).toBe(true)
})

test('preparation runs before genesis and persistence', async () => {
  const f = await fixture()
  const prepare = vi.fn(async (created: mls.CreateGroupResult) => {
    expect(f.stored()).toBeNull()
    return {
      ...created,
      group: (
        await mls.commitLedgerEntries({
          group: created.group,
          identity: f.identity,
          tokens: [
            await mls.signLedgerEntry({
              identity: f.identity,
              entry: {
                type: 'app.initial',
                groupID: created.group.groupID,
                subject: f.params.identity.id,
                value: 'initial',
              },
            }),
          ],
        })
      ).newGroup,
    }
  })
  const result = await f.create({ ...f.params, prepare })
  expect(prepare).toHaveBeenCalledOnce()
  const bytes = f.stored()
  if (bytes == null) throw new Error('Missing genesis')
  const anchor = mls.readHubAnchorKeys(result.group.anchor)
  if (anchor == null) throw new Error('Missing anchor')
  const genesis = hubChain.verifyHubStatement({
    signed: hubChain.decodeSignedHubStatement(bytes),
    publicKey: anchor.genesisKey,
    kind: 'genesis',
  })
  expect(genesis.rootEpoch).toBe(Number(result.group.epoch))
  expect(Number(result.group.epoch)).toBe(1)
})

test.each(['groupID', 'anchor', 'throw'])(
  'rejects invalid preparation: %s before storage',
  async (mode) => {
    const f = await fixture()
    const prepare = async (created: mls.CreateGroupResult) => {
      if (mode === 'throw') throw new Error('prepare refused')
      return await mls.createGroup({
        identity: f.identity,
        groupID: mode === 'groupID' ? 'different' : created.group.groupID,
        now: Date.now,
      })
    }
    await expect(f.create({ ...f.params, prepare })).rejects.toThrow()
    expect(f.params.registrationStore.put).not.toHaveBeenCalled()
    expect(f.params.persist).not.toHaveBeenCalled()
  },
)

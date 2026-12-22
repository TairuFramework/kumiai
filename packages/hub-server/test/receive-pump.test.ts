import { setImmediate as nextTurn } from 'node:timers/promises'
import type { HubKeyPair, HubStatement } from '@kumiai/hub-chain'
import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { type HubStore, NodeUnknownError } from '@kumiai/hub-protocol'
import { fromB64U, toB64, toB64U } from '@sozai/codec'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { createChainLayer } from '../src/chain.js'
import { createChainCache } from '../src/chain-cache.js'
import type { CreateHandlersParams, HubStoreErrorEvent } from '../src/handlers.js'
import { createHandlers } from '../src/handlers.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { ReceiveCredit, ReceivePump } from '../src/receive-pump.js'
import { HubClientRegistry } from '../src/registry.js'
import { createReapingStore } from './helpers/reaping-store.js'

const DID = 'did:key:publisher'
const WITNESS = 'did:key:witness'
const SERVER = 'did:key:hub'
const NOW = 1_800_000_000
const key = (seed: number) => hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
const genesisKey = key(1)
const root = key(2)
const child = key(3)
const controller = key(4)
const rendezvous = key(6)
const chainBytes = deriveChainID(genesisKey.publicKey)
const chainID = toB64U(chainBytes)
const rootBytes = deriveNodeID({ chainID: chainBytes, publicKey: root.publicKey })
const rootID = toB64U(rootBytes)
const childID = toB64U(deriveNodeID({ chainID: chainBytes, publicKey: child.publicKey }))
const commitTag = toB64U(key(8).publicKey)
const rendezvousTag = toB64U(key(9).publicKey)
const memberTag = toB64U(key(10).publicKey)
const commitTopic = deriveBoundTopicID({ chainID: chainBytes, tag: commitTag })
const rendezvousTopic = deriveBoundTopicID({ chainID: chainBytes, tag: rendezvousTag })
const memberTopic = deriveBoundTopicID({ chainID: chainBytes, tag: memberTag })

function signed(statement: HubStatement, signer: HubKeyPair): Uint8Array {
  return encodeSignedHubStatement(signHubStatement({ statement, secretKey: signer.secretKey }))
}

function genesis(overrides: Partial<Extract<HubStatement, { kind: 'genesis' }>> = {}) {
  return signed(
    {
      kind: 'genesis',
      chainID: chainBytes,
      rootEpoch: 7,
      rootKey: root.publicKey,
      rendezvousKey: rendezvous.publicKey,
      initialControllerKey: controller.publicKey,
      commitTag,
      rendezvousTag,
      ...overrides,
    },
    genesisKey,
  )
}

function proof(overrides: Partial<Extract<HubStatement, { kind: 'proof' }>> = {}, signer = root) {
  return signed(
    {
      kind: 'proof',
      audience: SERVER,
      requesterDID: DID,
      chainID: chainBytes,
      node: rootBytes,
      issuedAt: NOW,
      ...overrides,
    },
    signer,
  )
}

function rotation(
  overrides: Partial<Extract<HubStatement, { kind: 'rotation' }>> = {},
  signer = root,
) {
  return signed(
    {
      kind: 'rotation',
      chainID: chainBytes,
      parent: rootBytes,
      epoch: 8,
      childKey: child.publicKey,
      committerDID: DID,
      commitTopic,
      expectedHead: null,
      publishID: 'rotation-1',
      handover: null,
      ...overrides,
    },
    signer,
  )
}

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

async function fixture(options: Partial<CreateHandlersParams> = {}) {
  const f = await setup({
    rateLimits: { perDID: { rate: 10000, burst: 10000 }, perTopic: { rate: 10000, burst: 10000 } },
    ...options,
  })
  await f.prove()
  await f.prove(proof({ requesterDID: WITNESS }), WITNESS)
  await f.handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
  await f.store.subscribe({
    subscriberDID: WITNESS,
    topicID: memberTopic,
    chain: { chainID, kind: 'member' },
  })
  let sealingNode = rootID
  const send = async (count = 1, node = sealingNode) => {
    const ids: Array<string> = []
    for (let i = 0; i < count; i++) {
      const result = await f.handlers['hub/v1/publish'](
        context({ topicID: memberTopic, node, payload: toB64(new Uint8Array([i])) }),
      )
      ids.push(result.sequenceID)
    }
    return ids
  }
  const rotate = async () => {
    await f.publish()
    await f.prove(proof({ node: fromB64U(childID) }, child))
    sealingNode = childID
  }
  const advance = () =>
    f.prove(proof({ requesterDID: WITNESS, node: fromB64U(childID) }, child), WITNESS)
  function open(after?: string) {
    const abort = new AbortController()
    const written: Array<{ sequenceID: string }> = []
    let feed!: ReadableStreamDefaultController<{ ack: Array<string> }>
    const done = f.handlers['hub/v1/receive']({
      message: { payload: { iss: WITNESS } },
      param: { after },
      signal: abort.signal,
      readable: new ReadableStream({
        start(c) {
          feed = c
        },
      }),
      writable: new WritableStream({
        write(frame) {
          written.push(frame)
        },
      }),
    } as never) as Promise<void>
    onTestFinished(async () => {
      abort.abort()
      await done
    })
    return { written, abort, done, ack: (ids: Array<string>) => feed.enqueue({ ack: ids }) }
  }
  return { ...f, send, rotate, advance, open }
}

async function until(check: () => boolean | Promise<boolean>) {
  await expect.poll(check, { timeout: 2000 }).toBe(true)
}

describe('chain receive pump', () => {
  test('plain triggers resume beyond delivered pages and a held-only tail', async () => {
    const f = await fixture()
    const visible = await f.send(120)
    await f.rotate()
    const held = await f.send(80)
    const scans = vi.fn(f.store.fetchPending)
    const store: HubStore = { ...f.store, fetchPending: scans }
    const credit = new ReceiveCredit({ frames: 1000, bytes: 10000, timeout: 60000, onTimeout() {} })
    onTestFinished(() => credit.close())
    const written: Array<string> = []
    const pump = new ReceivePump({
      store,
      cache: createChainCache({ store }),
      chainID,
      did: WITNESS,
      credit,
      bytes: () => 1,
      write: async (message) => {
        written.push(message.sequenceID)
      },
      report: (error) => {
        throw error
      },
      finish() {},
      active: () => true,
    })
    pump.trigger()
    await until(() => written.length === visible.length)
    await nextTurn()
    expect(scans).toHaveBeenCalledTimes(3)
    const cursors: Array<string | undefined> = []
    const expectedCursors: Array<string | undefined> = []
    for (let index = 0; index < 5; index++) {
      const previous = held.at(-1)
      held.push(...(await f.send()))
      pump.trigger()
      await nextTurn()
      cursors.push(scans.mock.calls.at(-1)?.[0].from)
      expectedCursors.push(previous)
    }
    console.info('Pump plain-trigger work counts', {
      startupPages: 3,
      plainTriggers: 5,
      totalPages: scans.mock.calls.length,
    })
    expect(scans).toHaveBeenCalledTimes(8)
    expect(cursors).toEqual(expectedCursors)
    expect(written).toEqual(visible)
    await f.advance()
    pump.trigger()
    await until(() => written.length === visible.length + held.length)
    await nextTurn()
    expect(written).toEqual([...visible, ...held])
    const beforeDuplicate = scans.mock.calls.length
    pump.proved()
    await nextTurn()
    expect(scans.mock.calls[beforeDuplicate]?.[0].from).toBeUndefined()
    expect(written).toEqual([...visible, ...held])
    console.info('Pump work counts', {
      startupPages: 3,
      plainTriggers: 5,
      pagesBeforeProof: 8,
      cursors,
    })
  })

  test('reconnect legacy drain loads only unbound rows alongside a held backlog', async () => {
    const base = createMemoryStore()
    const fetch = vi.fn(base.fetch)
    const store: HubStore = { ...base, fetch }
    const f = await fixture({ authorize: () => true, store })
    await f.rotate()
    await f.send(120)
    await base.subscribe({ subscriberDID: WITNESS, topicID: 'unbound' })
    const visible: Array<string> = []
    for (let index = 0; index < 2; index++)
      visible.push(
        (await base.publish({ senderDID: DID, topicID: 'unbound', payload: new Uint8Array([1]) }))
          .sequenceID,
      )
    const channel = f.open()
    await until(() => channel.written.length === 2)
    await nextTurn()
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(visible)
    const rows = (await Promise.all(fetch.mock.results.map((result) => result.value))).reduce(
      (count, page) => count + page.messages.length,
      0,
    )
    console.info('Legacy reconnect work counts', {
      held: 120,
      storeCalls: fetch.mock.calls.length,
      loadedRows: rows,
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(rows).toBe(2)
  })

  test('uncontended credit reuses the page summary for forty frames', async () => {
    const f = await fixture()
    const ids = await f.send(40)
    const getChainVersion = vi.fn(f.store.getChainVersion)
    const getProof = vi.fn(f.store.getProof)
    const store: HubStore = { ...f.store, getChainVersion, getProof }
    const credit = new ReceiveCredit({ frames: 50, bytes: 10000, timeout: 60000, onTimeout() {} })
    onTestFinished(() => credit.close())
    const written: Array<string> = []
    const pump = new ReceivePump({
      store,
      cache: createChainCache({ store }),
      chainID,
      did: WITNESS,
      credit,
      bytes: () => 1,
      write: async (message) => {
        written.push(message.sequenceID)
      },
      report: (error) => {
        throw error
      },
      finish() {},
      active: () => true,
    })
    pump.trigger()
    await until(() => written.length === ids.length)
    expect(written).toEqual(ids)
    expect(getChainVersion).toHaveBeenCalledTimes(2)
    expect(getProof).toHaveBeenCalledTimes(2)
    console.info('Pump summary work counts', {
      frames: ids.length,
      versions: getChainVersion.mock.calls.length,
      proofs: getProof.mock.calls.length,
    })
  })

  test('direct live delivery refuses bound frames without chain routing', async () => {
    const f = await fixture({ authorize: () => true })
    await f.rotate()
    const channel = f.open()
    await until(() => f.registry.isOnline(WITNESS))
    await nextTurn()
    const send = f.registry.getClient(WITNESS)?.sendMessage
    if (send == null) throw new Error('Missing receive writer')
    for (const nodeID of [undefined, childID, rootID]) {
      send({
        sequenceID: `direct-${nodeID}`,
        senderDID: DID,
        topicID: memberTopic,
        nodeID,
        payload: new Uint8Array([1]),
      })
    }
    send({
      sequenceID: 'unbound-barrier',
      senderDID: DID,
      topicID: 'unbound',
      payload: new Uint8Array([1]),
    })
    await until(() => channel.written.some((frame) => frame.sequenceID === 'unbound-barrier'))
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(['unbound-barrier'])
    await f.send(1, rootID)
    await until(() => channel.written.length === 2)
  })

  test('a bound publish notification delayed past the drain does not redeliver the pending frame', async () => {
    const base = createMemoryStore()
    const committed = Promise.withResolvers<void>()
    const releaseNotification = Promise.withResolvers<void>()
    const drained = Promise.withResolvers<void>()
    const receivedAll = Promise.withResolvers<void>()
    let holdNotification = true
    const store: HubStore = {
      ...base,
      async listPendingChains(params) {
        await committed.promise
        return base.listPendingChains(params)
      },
      async getSubscribers(params) {
        if (holdNotification) {
          holdNotification = false
          committed.resolve()
          await releaseNotification.promise
        }
        return base.getSubscribers(params)
      },
    }
    const f = await fixture({ store })
    const abort = new AbortController()
    const written: Array<{ sequenceID: string }> = []
    const done = f.handlers['hub/v1/receive']({
      message: { payload: { iss: WITNESS } },
      param: {},
      signal: abort.signal,
      readable: new ReadableStream(),
      writable: new WritableStream<{ sequenceID: string }>({
        write(frame) {
          written.push(frame)
          if (written.length === 1) drained.resolve()
          if (written.length === 5) receivedAll.resolve()
        },
      }),
    } as never)
    onTestFinished(async () => {
      releaseNotification.resolve()
      abort.abort()
      await done
    })
    const publishing = f.send()
    await drained.promise
    await nextTurn()
    releaseNotification.resolve()
    const published = [...(await publishing), ...(await f.send(4))]
    await receivedAll.promise
    await nextTurn()
    abort.abort()
    await done

    expect(written.map((frame) => frame.sequenceID)).toEqual(published)
    expect(new Set(written.map((frame) => frame.sequenceID)).size).toBe(published.length)
  })

  test.each([
    [false, true],
    [true, false],
    [false, false],
  ])(
    'absent authority never scans pending (version %s, proof %s)',
    async (initialVersion, initialProof) => {
      const f = await fixture()
      await f.send()
      let versionExists = initialVersion
      let proofExists = initialProof
      const base = f.store
      const scans = vi.fn(base.fetchPending)
      const ack = vi.fn(base.ack)
      const store: HubStore = {
        ...base,
        getChainVersion: async (params) => (versionExists ? base.getChainVersion(params) : null),
        getProof: async (params) => (proofExists ? base.getProof(params) : null),
        fetchPending: async (params) => {
          if (!versionExists || !proofExists)
            throw new Error('Unexpected pending scan without authority')
          return scans(params)
        },
        ack,
      }
      const credit = new ReceiveCredit({ frames: 1, bytes: 100, timeout: 60000, onTimeout() {} })
      onTestFinished(() => credit.close())
      const writes = vi.fn(async () => {})
      const errors: Array<unknown> = []
      const pump = new ReceivePump({
        store,
        cache: createChainCache({ store }),
        chainID,
        did: WITNESS,
        credit,
        bytes: () => 1,
        write: writes,
        report: (error) => errors.push(error),
        finish() {},
        active: () => true,
      })
      pump.trigger()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(scans).not.toHaveBeenCalled()
      expect(writes).not.toHaveBeenCalled()
      expect(ack).not.toHaveBeenCalled()
      expect(errors).toEqual([])
      versionExists = true
      proofExists = true
      pump.proved()
      await until(() => writes.mock.calls.length === 1)
      pump.proved()
      await until(() => scans.mock.calls.length === 2)
      expect(writes).toHaveBeenCalledTimes(1)
      expect(ack).not.toHaveBeenCalled()
    },
  )

  test('proof during credit wait releases an older held row', async () => {
    const f = await fixture()
    await f.rotate()
    const [X] = await f.send()
    const [Y, Z] = await f.send(2, rootID)
    const credit = new ReceiveCredit({ frames: 1, bytes: 100, timeout: 60000, onTimeout() {} })
    onTestFinished(() => credit.close())
    const waiting = Promise.withResolvers<void>()
    const acquire = credit.acquire.bind(credit)
    let reservations = 0
    vi.spyOn(credit, 'acquire').mockImplementation((bytes) => {
      reservations++
      if (reservations === 2) waiting.resolve()
      return acquire(bytes)
    })
    const written: Array<string> = []
    const ack = vi.spyOn(f.store, 'ack')
    const pump = new ReceivePump({
      store: f.store,
      cache: createChainCache({ store: f.store }),
      chainID,
      did: WITNESS,
      credit,
      bytes: () => 1,
      write: async (message) => {
        written.push(message.sequenceID)
      },
      report: (error) => {
        throw error
      },
      finish() {},
      active: () => true,
    })
    pump.trigger()
    await waiting.promise
    expect(written).toEqual([Y])
    expect(reservations).toBe(2)
    await f.advance()
    pump.proved()
    credit.release(1)
    await until(() => written.length === 2)
    expect(written).toEqual([Y, X])
    expect(ack).not.toHaveBeenCalled()
    expect(
      (await f.store.fetch({ recipientDID: WITNESS })).messages.map(
        (message) => message.sequenceID,
      ),
    ).toContain(X)
    credit.release(1)
    await until(() => written.length === 3)
    expect(written).toEqual([Y, X, Z])
    pump.proved()
    pump.proved()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(written).toEqual([Y, X, Z])
    const reconnect = f.open(Z)
    await until(() => reconnect.written.length === 3)
    expect(reconnect.written.map((message) => message.sequenceID)).toContain(X)
  })

  test.each(['revision', 'version'] as const)(
    'another layer changes only %s during credit wait and restarts the pending scan',
    async (change) => {
      const f = await setup()
      const base = f.store
      await f.prove()
      await base.bindTopics({ chainID, did: DID, topicIDs: [memberTopic] })
      await f.publish()
      await f.prove(proof({ node: fromB64U(childID) }, child))
      await f.prove(proof({ requesterDID: WITNESS, node: fromB64U(childID) }, child), WITNESS)
      if (change === 'version') await f.prove(proof({ requesterDID: WITNESS }), WITNESS)
      await base.subscribe({
        subscriberDID: WITNESS,
        topicID: memberTopic,
        chain: { chainID, kind: 'member' },
      })
      const ids: Array<string> = []
      for (const nodeID of [rootID, childID, childID]) {
        ids.push(
          (
            await base.publish({
              senderDID: DID,
              topicID: memberTopic,
              payload: new Uint8Array([1]),
              chain: { chainID, kind: 'member', nodeID },
            })
          ).sequenceID,
        )
      }
      const [X, Y, Z] = ids
      const beforeVersion = await base.getChainVersion({ chainID })
      const beforeProof = await base.getProof({ chainID, did: WITNESS })
      let first = true
      const scans = vi.fn(async (params: Parameters<HubStore['fetchPending']>[0]) => {
        const limit = first ? 1 : params.limit
        first = false
        return base.fetchPending({ ...params, limit })
      })
      const store: HubStore = { ...base, fetchPending: scans }
      const credit = new ReceiveCredit({ frames: 1, bytes: 100, timeout: 60000, onTimeout() {} })
      onTestFinished(() => credit.close())
      const waiting = Promise.withResolvers<void>()
      const acquire = credit.acquire.bind(credit)
      let reservations = 0
      vi.spyOn(credit, 'acquire').mockImplementation((bytes) => {
        reservations++
        if (reservations === 2) waiting.resolve()
        return acquire(bytes)
      })
      const release = vi.spyOn(credit, 'release')
      const written: Array<string> = []
      const errors: Array<unknown> = []
      const ack = vi.spyOn(store, 'ack')
      const pump = new ReceivePump({
        store,
        cache: createChainCache({ store }),
        chainID,
        did: WITNESS,
        credit,
        bytes: () => 1,
        write: async (message) => {
          written.push(message.sequenceID)
        },
        report: (error) => errors.push(error),
        finish() {},
        active: () => true,
      })
      pump.trigger()
      await waiting.promise
      const firstID = change === 'revision' ? Y : X
      expect(written).toEqual([firstID])
      expect(scans.mock.calls[1]?.[0].from).toBe(firstID)
      if (change === 'revision') {
        const other = createChainLayer({
          store: base,
          serverDID: SERVER,
          now: () => NOW,
          onProved() {},
        })
        await other.prove({ did: WITNESS, proof: proof({ requesterDID: WITNESS }) })
        expect(await base.getChainVersion({ chainID })).toBe(beforeVersion)
        expect((await base.getProof({ chainID, did: WITNESS }))?.revision).toBe(
          (beforeProof?.revision ?? 0) + 1,
        )
      } else {
        await base.adoptByController({
          chainID,
          parentID: rootID,
          childID,
          seq: 1,
          controllerKey: controller.publicKey,
        })
        expect(await base.getProof({ chainID, did: WITNESS })).toEqual(beforeProof)
        expect(await base.getChainVersion({ chainID })).toBeGreaterThan(beforeVersion ?? 0)
      }
      const fresh = {
        version: await base.getChainVersion({ chainID }),
        proof: {
          did: WITNESS,
          revision: (await base.getProof({ chainID, did: WITNESS }))?.revision,
        },
      }
      credit.release(1)
      await until(() => written.length === 2)
      expect(written).toEqual(change === 'revision' ? [Y, X] : [X, Y])
      expect(scans).toHaveBeenCalledTimes(3)
      expect(scans.mock.calls[2]?.[0]).toMatchObject({ expect: fresh })
      expect(scans.mock.calls[2]?.[0].from).toBeUndefined()
      expect(release).toHaveBeenCalledTimes(2)
      expect(reservations).toBe(4)
      credit.release(1)
      await until(() => written.length === 3)
      expect(written).toEqual(change === 'revision' ? [Y, X, Z] : [X, Y, Z])
      expect(new Set(written).size).toBe(3)
      expect(ack).not.toHaveBeenCalled()
      expect(errors).toEqual([])
      expect(
        (await base.fetch({ recipientDID: WITNESS })).messages.map((message) => message.sequenceID),
      ).toEqual(ids)
    },
  )

  test.each([
    ['member', undefined],
    ['member', null],
    ['commit', undefined],
    ['commit', null],
  ] as const)(
    'missing %s tag %s is skipped without acknowledging or stalling later rows',
    async (kind, nodeID) => {
      const base = createMemoryStore()
      const reports: Array<HubStoreErrorEvent> = []
      let invalid: string | undefined
      const store: HubStore = {
        ...base,
        fetchPending: async (params) => {
          const page = await base.fetchPending(params)
          return {
            ...page,
            messages: page.messages.map((message) =>
              message.sequenceID === invalid ? { ...message, nodeID } : message,
            ),
          }
        },
      }
      const f = await fixture({ store, onStoreError: (event) => reports.push(event) })
      const ids: Array<string> = []
      if (kind === 'member') ids.push(...(await f.send(2)))
      else {
        await base.subscribe({
          subscriberDID: WITNESS,
          topicID: commitTopic,
          chain: { chainID, kind: 'commit' },
        })
        const first = await f.publish()
        const next = await f.publish({
          expectedHead: first.sequenceID,
          publishID: 'malformed-sibling',
          rotation: toB64(
            rotation({
              childKey: key(44).publicKey,
              expectedHead: first.sequenceID,
              publishID: 'malformed-sibling',
            }),
          ),
        })
        ids.push(first.sequenceID, next.sequenceID)
      }
      invalid = ids[0]
      const ack = vi.spyOn(base, 'ack')
      const channel = f.open()
      await until(() => channel.written.length === 1)
      expect(channel.written.map((message) => message.sequenceID)).toEqual(ids.slice(1))
      expect(reports).toHaveLength(1)
      expect(reports[0]?.error).toBeInstanceOf(NodeUnknownError)
      expect(ack).not.toHaveBeenCalled()
      expect((await base.fetch({ recipientDID: WITNESS })).messages).toHaveLength(2)
    },
  )

  test.each([false, true])(
    'idle reaping preserves authorised pending but unsubscribe deletes it (decorated: %s)',
    async (decorate) => {
      const base = createMemoryStore()
      const supplied = { ...base, ack: vi.fn(base.ack) }
      const store = createReapingStore({
        store: decorate ? Object.freeze(supplied) : supplied,
        purgeSubscriptions: async () => {
          return [{ topicID: memberTopic, subscriberDID: WITNESS }]
        },
      })
      const f = await fixture({ store })
      const retry = {
        senderDID: DID,
        topicID: memberTopic,
        payload: new Uint8Array([42]),
        publishID: 'reaped-retry',
        chain: { chainID, kind: 'member' as const, nodeID: rootID },
      }
      const readable = [(await store.publish(retry)).sequenceID]
      await f.rotate()
      const held = await f.send()
      await store.purgeSubscriptions?.({ olderThan: 0 })
      expect(await store.getSubscribers({ topicID: memberTopic })).toEqual([])
      expect(await store.publish(retry)).toMatchObject({
        sequenceID: readable[0],
        deduped: true,
        storedBytes: 0,
      })
      const acknowledging = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      onTestFinished(() => release.resolve())
      supplied.ack.mockImplementationOnce(async (input) => {
        acknowledging.resolve()
        await release.promise
        return await base.ack(input)
      })
      const publishing = f.send()
      await acknowledging.promise
      const pendingDuringPublish = store.fetch({ recipientDID: WITNESS })
      release.resolve()
      const future = await publishing
      expect((await pendingDuringPublish).messages.map((message) => message.sequenceID)).toEqual([
        ...readable,
        ...held,
      ])
      await f.advance()
      const channel = f.open()
      await until(() => channel.written.length >= 2)
      expect(channel.written.map((message) => message.sequenceID)).toEqual([...readable, ...held])
      expect((await base.fetch({ recipientDID: WITNESS })).messages).toHaveLength(2)
      expect(
        (await store.fetch({ recipientDID: WITNESS })).messages.map(
          (message) => message.sequenceID,
        ),
      ).not.toContain(future[0])
      channel.abort.abort()
      await channel.done
      await store.unsubscribe({ subscriberDID: WITNESS, topicID: memberTopic })
      await f.advance()
      const renewed = f.open()
      await until(() => f.registry.isOnline(WITNESS))
      expect((await base.fetch({ recipientDID: WITNESS })).messages).toEqual([])
      expect(renewed.written).toEqual([])
      renewed.abort.abort()
      await renewed.done
      await store.subscribe({
        subscriberDID: WITNESS,
        topicID: memberTopic,
        chain: { chainID, kind: 'member' },
      })
      expect(await store.getSubscribers({ topicID: memberTopic })).toEqual([WITNESS])
      const next = await f.send()
      const subscribed = f.open()
      await until(() => subscribed.written.length === 1)
      expect(subscribed.written.map((message) => message.sequenceID)).toEqual(next)
    },
  )

  test('a pump run with no chain change reads no full view', async () => {
    const f = await fixture()
    const views = vi.spyOn(f.store, 'getChainView')
    const channel = f.open()
    await until(() => f.registry.isOnline(WITNESS))
    const first = await f.send()
    await until(() => channel.written.length === 1)
    const before = views.mock.calls.length
    await f.send()
    await until(() => channel.written.length === 2)
    expect(first).toHaveLength(1)
    expect(before).toBe(0)
    expect(views).not.toHaveBeenCalled()
  })

  test('a newly accepted node is held without loading a tree', async () => {
    const f = await fixture()
    await f.rotate()
    const ids = await f.send()
    const views = vi.spyOn(f.store, 'getChainView')
    const scans = vi.spyOn(f.store, 'fetchPending')
    const channel = f.open()
    await until(() => scans.mock.calls.length > 0)
    expect(channel.written).toEqual([])
    expect(views).not.toHaveBeenCalled()
    expect(
      (await f.store.fetch({ recipientDID: WITNESS })).messages.map(
        (message) => message.sequenceID,
      ),
    ).toEqual(ids)
    await f.advance()
    await until(() => channel.written.length === 1)
    expect(channel.written.map((message) => message.sequenceID)).toEqual(ids)
  })

  test('a sibling proof moved through another layer rescans without acknowledging the frame', async () => {
    const base = createMemoryStore()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let pause = true
    const store: HubStore = {
      ...base,
      async fetchPending(params) {
        const page = await base.fetchPending(params)
        if (pause) {
          pause = false
          entered.resolve()
          await resume.promise
        }
        return page
      },
    }
    const f = await setup({ store })
    await f.prove()
    await store.bindTopics({ chainID, did: DID, topicIDs: [memberTopic] })
    const first = await f.publish()
    const sibling = key(5)
    const siblingBytes = deriveNodeID({ chainID: chainBytes, publicKey: sibling.publicKey })
    await f.publish({
      expectedHead: first.sequenceID,
      publishID: 'sibling',
      rotation: toB64(
        rotation({
          childKey: sibling.publicKey,
          expectedHead: first.sequenceID,
          publishID: 'sibling',
        }),
      ),
    })
    await f.prove(proof({ requesterDID: WITNESS, node: fromB64U(childID) }, child), WITNESS)
    await f.prove(proof({ node: siblingBytes }, sibling))
    await store.subscribe({
      subscriberDID: WITNESS,
      topicID: memberTopic,
      chain: { chainID, kind: 'member' },
    })
    const sent = await store.publish({
      senderDID: DID,
      topicID: memberTopic,
      payload: root.publicKey,
      chain: { chainID, kind: 'member', nodeID: toB64U(siblingBytes) },
    })
    const version = await store.getChainVersion({ chainID })
    const credit = new ReceiveCredit({ frames: 1, bytes: 100, timeout: 60000, onTimeout() {} })
    onTestFinished(() => credit.close())
    const written: Array<string> = []
    const errors: Array<unknown> = []
    const ack = vi.spyOn(store, 'ack')
    const pump = new ReceivePump({
      store,
      cache: createChainCache({ store }),
      chainID,
      did: WITNESS,
      credit,
      bytes: () => 1,
      write: async (message) => {
        written.push(message.sequenceID)
      },
      report: (error) => errors.push(error),
      finish() {},
      active: () => true,
    })
    pump.trigger()
    await entered.promise
    const other = createChainLayer({ store, serverDID: SERVER, now: () => NOW, onProved() {} })
    await other.prove({
      did: WITNESS,
      proof: proof({ requesterDID: WITNESS, node: siblingBytes }, sibling),
    })
    expect(await store.getChainVersion({ chainID })).toBe(version)
    expect(
      (await base.fetch({ recipientDID: WITNESS, limit: 50 })).messages.map(
        (message) => message.sequenceID,
      ),
    ).toEqual([sent.sequenceID])
    resume.resolve()
    await until(() => written.length === 1 || ack.mock.calls.length > 0)
    expect(ack).not.toHaveBeenCalled()
    expect(written).toEqual([sent.sequenceID])
    expect(errors).toEqual([])
    expect(
      (await base.fetch({ recipientDID: WITNESS, limit: 50 })).messages.map(
        (message) => message.sequenceID,
      ),
    ).toEqual([sent.sequenceID])
  })

  test('a duplicate parent proof during credit wait preserves child authority', async () => {
    const f = await fixture()
    await f.rotate()
    await f.advance()
    const ids = await f.send()
    const scans = vi.spyOn(f.store, 'fetchPending')
    const credit = new ReceiveCredit({ frames: 1, bytes: 1, timeout: 60000, onTimeout() {} })
    onTestFinished(() => credit.close())
    expect(await credit.acquire(1)).toBe(true)
    const waiting = Promise.withResolvers<void>()
    const acquire = credit.acquire.bind(credit)
    vi.spyOn(credit, 'acquire').mockImplementation((bytes) => {
      waiting.resolve()
      return acquire(bytes)
    })
    const release = vi.spyOn(credit, 'release')
    const writes = vi.fn(async () => {})
    const ack = vi.spyOn(f.store, 'ack')
    const errors: Array<unknown> = []
    const pump = new ReceivePump({
      store: f.store,
      cache: createChainCache({ store: f.store }),
      chainID,
      did: WITNESS,
      credit,
      bytes: () => 1,
      write: writes,
      report: (error) => errors.push(error),
      finish() {},
      active: () => true,
    })
    pump.trigger()
    await waiting.promise
    const other = createChainLayer({
      store: f.store,
      serverDID: SERVER,
      now: () => NOW,
      onProved() {},
    })
    await other.prove({ did: WITNESS, proof: proof({ requesterDID: WITNESS }) })
    credit.release(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(writes).toHaveBeenCalledTimes(1)
    expect(ack).not.toHaveBeenCalled()
    expect(errors).toEqual([])
    expect(release).toHaveBeenCalledTimes(1)
    expect(scans).toHaveBeenCalledTimes(1)
    expect(
      (await f.store.fetch({ recipientDID: WITNESS, limit: 50 })).messages.map(
        (message) => message.sequenceID,
      ),
    ).toEqual(ids)
    credit.release(1)
    expect(await acquire(1)).toBe(true)
  })

  test.each([false, true])(
    'rendezvous binding lookup is limited to unknown metadata (%s)',
    async (unknown) => {
      const base = createMemoryStore()
      const store: HubStore = {
        ...base,
        async fetchPending(params) {
          const page = await base.fetchPending(params)
          return unknown
            ? {
                ...page,
                messages: page.messages.map((message) => ({ ...message, binding: undefined })),
              }
            : page
        },
      }
      const f = await fixture({ store })
      await f.store.subscribe({
        subscriberDID: WITNESS,
        topicID: rendezvousTopic,
        chain: { chainID, kind: 'rendezvous' },
      })
      const sent = await f.store.publish({
        senderDID: DID,
        topicID: rendezvousTopic,
        payload: root.publicKey,
        chain: { chainID, kind: 'rendezvous' },
      })
      await f.store.publish({
        senderDID: DID,
        topicID: rendezvousTopic,
        payload: child.publicKey,
        chain: { chainID, kind: 'rendezvous' },
      })
      const lookup = vi.spyOn(f.store, 'getTopicBinding')
      const channel = f.open()
      await until(() => channel.written.length === 2)
      expect(channel.written[0]?.sequenceID).toBe(sent.sequenceID)
      if (unknown) expect(lookup).toHaveBeenCalledTimes(1)
      else expect(lookup).not.toHaveBeenCalled()
    },
  )

  test.each(['version', 'pending', 'proof'] as const)(
    'a transient %s failure ends the channel and reconnect replays without overtaking',
    async (failure) => {
      const base = createMemoryStore()
      const reports: Array<unknown> = []
      let armed = false
      const fail = (operation: string) => {
        if (armed && failure === operation) {
          armed = false
          throw new Error('Transient receive store failure')
        }
      }
      const store: HubStore = {
        ...base,
        async getChainVersion(params) {
          fail('version')
          return base.getChainVersion(params)
        },
        async fetchPending(params) {
          fail('pending')
          return base.fetchPending(params)
        },
        async getProof(params) {
          fail('proof')
          return base.getProof(params)
        },
      }
      const f = await fixture({ store, onStoreError: (event) => reports.push(event) })
      await base.subscribe({
        subscriberDID: WITNESS,
        topicID: rendezvousTopic,
        chain: { chainID, kind: 'rendezvous' },
      })
      const first = await base.publish({
        senderDID: DID,
        topicID: rendezvousTopic,
        payload: root.publicKey,
        chain: { chainID, kind: 'rendezvous' },
      })
      const later = await f.send()
      armed = true
      const channel = f.open(later[0])
      await until(() => reports.length === 1 && !f.registry.isOnline(WITNESS))
      await channel.done
      expect(channel.written).toEqual([])
      expect((await base.fetch({ recipientDID: WITNESS, limit: 50 })).messages).toHaveLength(2)
      const reconnected = f.open(later[0])
      await until(() => reconnected.written.length === 2)
      expect(reconnected.written.map((frame) => frame.sequenceID)).toEqual([
        first.sequenceID,
        ...later,
      ])
    },
  )

  test('a proof moved backwards through another chain layer is reloaded on local publish', async () => {
    const base = createMemoryStore()
    let scans = 0
    const store: HubStore = {
      ...base,
      async fetchPending(params) {
        scans++
        return base.fetchPending(params)
      },
    }
    const f = await fixture({ store })
    await f.rotate()
    await f.advance()
    const channel = f.open()
    const first = await f.send()
    await until(() => channel.written.length === 1)
    channel.ack(first)
    await until(
      async () => (await base.fetch({ recipientDID: WITNESS, limit: 50 })).messages.length === 0,
    )
    const other = createHandlers({
      store: base,
      registry: new HubClientRegistry(),
      serverDID: SERVER,
      now: () => NOW,
    })
    await other['hub/v1/chain/prove'](
      context({ proof: toB64(proof({ requesterDID: WITNESS })) }, WITNESS),
    )
    const before = scans
    const held = await f.send()
    await until(() => scans > before)
    await base.subscribe({
      subscriberDID: WITNESS,
      topicID: rendezvousTopic,
      chain: { chainID, kind: 'rendezvous' },
    })
    const visible = await f.handlers['hub/v1/publish'](
      context({ topicID: rendezvousTopic, payload: toB64(root.publicKey) }),
    )
    await until(() => channel.written.length >= 2)
    await until(() => channel.written.length === 3)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual([
      ...first,
      ...held,
      visible.sequenceID,
    ])
    expect(
      (await base.fetch({ recipientDID: WITNESS, limit: 50 })).messages.map(
        (frame) => frame.sequenceID,
      ),
    ).toContain(held[0])
  })

  test('a held child frame follows a later visible parent frame after the child proof', async () => {
    const f = await fixture()
    await f.rotate()
    const held = await f.send()
    await f.prove(proof())
    const visible = await f.send(1, rootID)
    const channel = f.open()
    await until(() => channel.written.length === 1)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(visible)
    await f.advance()
    await until(() => channel.written.length === 2)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual([...visible, ...held])
  })

  test('an acked rendezvous row in a stale page is not written again after held rows consume credit', async () => {
    const base = createMemoryStore()
    const acked = Promise.withResolvers<void>()
    const scanned = Promise.withResolvers<void>()
    let capture = false
    let capturedScans = 0
    const store: HubStore = {
      ...base,
      async ack(params) {
        await base.ack(params)
        acked.resolve()
      },
      async fetchPending(params) {
        const page = await base.fetchPending(params)
        if (capture) {
          capturedScans++
          scanned.resolve()
        }
        return page
      },
    }
    const f = await fixture({ store, receiveWindow: 2, receiveAckTimeout: 60000 })
    await f.rotate()
    const held = await f.send(2)
    await base.subscribe({
      subscriberDID: WITNESS,
      topicID: rendezvousTopic,
      chain: { chainID, kind: 'rendezvous' },
    })
    const rv = await base.publish({
      senderDID: DID,
      topicID: rendezvousTopic,
      payload: root.publicKey,
      chain: { chainID, kind: 'rendezvous' },
    })
    const channel = f.open()
    await until(() => channel.written.length === 1)
    capture = true
    await f.advance()
    await scanned.promise
    await until(() => channel.written.length === 2)
    channel.ack([rv.sequenceID, ...held.slice(0, 1)])
    await acked.promise
    await until(() => channel.written.length >= 3)
    await f.advance()
    await until(() => capturedScans >= 2)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual([rv.sequenceID, ...held])
  })

  test('held frames exceed the live buffer limit and become visible in order after proving the child', async () => {
    const f = await fixture({ receiveBufferLimit: 2 })
    const channel = f.open()
    await until(() => f.registry.isOnline(WITNESS))
    await f.rotate()
    const ids = await f.send(60)
    await f.advance()
    await until(() => channel.written.length === ids.length)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(ids)
    expect(f.registry.isOnline(WITNESS)).toBe(true)
  })

  test('a page larger than the window drains with a live buffer below the page size', async () => {
    const f = await fixture({ receiveWindow: 1, receiveBufferLimit: 2 })
    const ids = await f.send(65)
    const channel = f.open()
    for (let i = 0; i < ids.length; i++) {
      await until(() => channel.written.length === i + 1)
      channel.ack(ids.slice(i, i + 1))
    }
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(ids)
  })

  test('queued descendants remain authorised after a duplicate parent proof', async () => {
    const f = await fixture({ receiveWindow: 1 })
    await f.rotate()
    await f.advance()
    const ids = await f.send(2)
    const channel = f.open()
    await until(() => channel.written.length === 1)
    await f.prove(proof({ requesterDID: WITNESS }), WITNESS)
    channel.ack(ids.slice(0, 1))
    await until(() => channel.written.length === 2)
    await f.advance()
    await until(() => channel.written.length === 2)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(ids)
  })

  test('ack timeout releases credit without re-sending delivered frames', async () => {
    const f = await fixture({ receiveWindow: 1, receiveAckTimeout: 20 })
    const ids = await f.send(2)
    const channel = f.open()
    await until(() => channel.written.length === 2)
    await f.prove(proof({ requesterDID: WITNESS }), WITNESS)
    await f.send()
    await until(() => channel.written.length === 3)
    expect(channel.written.slice(0, 2).map((frame) => frame.sequenceID)).toEqual(ids)
  })

  test('a newly created node stays held without a tree read, then delivers after proof', async () => {
    const base = createMemoryStore()
    let views = 0
    let reads = 0
    const store: HubStore = {
      ...base,
      async getChainView(params) {
        views++
        return base.getChainView(params)
      },
      async fetchPending(params) {
        reads++
        return base.fetchPending(params)
      },
    }
    const f = await fixture({ store })
    const channel = f.open()
    const first = await f.send()
    await until(() => channel.written.length === 1)
    channel.ack(first)
    const before = views
    await f.rotate()
    const childFrames = await f.send()
    const scanned = reads
    await until(() => reads > scanned)
    expect(views).toBe(before)
    expect(channel.written).toHaveLength(1)
    await f.advance()
    await until(() => channel.written.length === 2)
    expect(channel.written[1]?.sequenceID).toBe(childFrames[0])
  })

  test('a proof between the version read and proof read refreshes and writes without reporting', async () => {
    const base = createMemoryStore()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let armed = false
    let views = 0
    const errors: Array<unknown> = []
    const store: HubStore = {
      ...base,
      async getChainVersion(params) {
        const view = await base.getChainVersion(params)
        views++
        if (armed && views === 1) {
          entered.resolve()
          await resume.promise
        }
        return view
      },
    }
    const f = await fixture({ store, onStoreError: (event) => errors.push(event) })
    const first = await f.send()
    armed = true
    views = 0
    const channel = f.open()
    await entered.promise
    await f.rotate()
    const next = await f.send()
    await f.advance()
    resume.resolve()
    await until(() => channel.written.length === 2)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual([...first, ...next])
    expect(errors).toEqual([])
    expect(views).toBeGreaterThanOrEqual(2)
  })

  test('sibling delivery rows remain held without acknowledgement', async () => {
    const f = await fixture()
    await f.rotate()
    const node = await f.store.getNode({ chainID, nodeID: childID })
    if (node == null) throw new Error('Missing child')
    const siblingKey = key(44)
    const siblingID = toB64U(deriveNodeID({ chainID: chainBytes, publicKey: siblingKey.publicKey }))
    await f.store.publish({
      senderDID: DID,
      topicID: commitTopic,
      payload: siblingKey.publicKey,
      retain: 'log',
      publishID: 'sibling-rotation',
      expectedHead: node.acceptedSeq,
      chain: {
        kind: 'rotation',
        chainID,
        parentID: rootID,
        delegationNonce: null,
        child: {
          ...node,
          nodeID: siblingID,
          key: siblingKey.publicKey,
          publishID: 'sibling-rotation',
        },
      },
    })
    await f.store.recordProof({ chainID, did: DID, nodeID: siblingID })
    const ids = await f.send(1, siblingID)
    await f.advance()
    const channel = f.open()
    await until(() => f.registry.isOnline(WITNESS))
    expect(
      (await f.store.fetch({ recipientDID: WITNESS })).messages.map(
        (message) => message.sequenceID,
      ),
    ).toEqual(ids)
    expect(channel.written).toEqual([])
    expect(ids).toHaveLength(1)
  })

  test('an authorised old parent frame remains pending until explicit acknowledgement', async () => {
    const f = await fixture({ receiveWindow: 1 })
    await f.rotate()
    const ids = await f.send(1, rootID)
    await f.advance()
    const ack = vi.spyOn(f.store, 'ack')
    const channel = f.open()
    await until(() => channel.written.length === 1)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(ids)
    expect(ack).not.toHaveBeenCalled()
    channel.ack(ids)
    await until(() => ack.mock.calls.length === 1)
  })

  test('rendezvous frames reach a rendezvous-only reader', async () => {
    const f = await setup()
    await f.prove()
    await f.store.recordRendezvousProof({ chainID, did: WITNESS })
    await f.store.subscribe({
      subscriberDID: WITNESS,
      topicID: rendezvousTopic,
      chain: { chainID, kind: 'rendezvous' },
    })
    const frame = await f.store.publish({
      senderDID: DID,
      topicID: rendezvousTopic,
      payload: root.publicKey,
      chain: { chainID, kind: 'rendezvous' },
    })
    const abort = new AbortController()
    const written: Array<{ sequenceID: string }> = []
    const done = f.handlers['hub/v1/receive']({
      message: { payload: { iss: WITNESS } },
      param: {},
      signal: abort.signal,
      readable: new ReadableStream(),
      writable: new WritableStream({
        write(frame) {
          written.push(frame)
        },
      }),
    } as never) as Promise<void>
    onTestFinished(async () => {
      abort.abort()
      await done
    })
    await until(() => written.length === 1)
    expect(written[0]?.sequenceID).toBe(frame.sequenceID)
  })

  test('duplicate proof restarts scanning without duplicate writes', async () => {
    const base = createMemoryStore()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let reads = 0
    const store: HubStore = {
      ...base,
      async fetchPending(params) {
        const page = await base.fetchPending(params)
        reads++
        if (reads === 1) {
          entered.resolve()
          await resume.promise
        }
        return page
      },
    }
    const f = await fixture({ store })
    await f.rotate()
    const ids = await f.send(3)
    const channel = f.open()
    await entered.promise
    await f.advance()
    await f.advance()
    resume.resolve()
    await until(() => channel.written.length === 3)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(ids)
    expect(reads).toBe(2)
  })

  test('delayed earlier publish fan-out preserves commit order', async () => {
    const base = createMemoryStore()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let calls = 0
    const store: HubStore = {
      ...base,
      async getSubscribers(params) {
        calls++
        if (calls === 1) {
          entered.resolve()
          await resume.promise
        }
        return base.getSubscribers(params)
      },
    }
    const f = await fixture({ store })
    const prior: Array<string> = []
    for (let i = 0; i < 100; i++) {
      const result = await base.publish({
        senderDID: DID,
        topicID: memberTopic,
        payload: root.publicKey,
        chain: { chainID, kind: 'member', nodeID: rootID },
      })
      prior.push(result.sequenceID)
    }
    await base.ack({ recipientDID: WITNESS, sequenceIDs: prior })
    const channel = f.open()
    await until(() => f.registry.isOnline(WITNESS))
    const first = f.send()
    await entered.promise
    const second = await f.send()
    await until(() => channel.written.length === 2)
    resume.resolve()
    const earlier = await first
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual([...earlier, ...second])
  })

  test('shared FIFO credit drains two chains and unbound traffic through timeout and teardown', async () => {
    const f = await fixture({ authorize: () => true, receiveWindow: 1, receiveAckTimeout: 20 })
    const secondGenesis = genesis({ chainID: deriveChainID(key(45).publicKey) })
    const secondID = toB64U(deriveChainID(key(45).publicKey))
    const secondRootID = toB64U(
      deriveNodeID({ chainID: fromB64U(secondID), publicKey: root.publicKey }),
    )
    const original = await f.store.getChain({ chainID })
    const originalRoot = await f.store.getNode({ chainID, nodeID: rootID })
    if (original == null || originalRoot == null) throw new Error('Missing chain')
    const secondTopic = deriveBoundTopicID({ chainID: fromB64U(secondID), tag: memberTag })
    await f.store.registerChain({
      chain: {
        ...original.chain,
        chainID: secondID,
        rootID: secondRootID,
        genesis: secondGenesis,
        genesisKey: key(45).publicKey,
        commitTopicID: deriveBoundTopicID({ chainID: fromB64U(secondID), tag: commitTag }),
        rendezvousTopicID: deriveBoundTopicID({ chainID: fromB64U(secondID), tag: rendezvousTag }),
      },
      root: { ...originalRoot, chainID: secondID, nodeID: secondRootID },
    })
    for (const did of [DID, WITNESS])
      await f.store.recordProof({ chainID: secondID, did, nodeID: secondRootID })
    await f.store.bindTopics({ chainID: secondID, did: DID, topicIDs: [secondTopic] })
    await f.store.subscribe({
      subscriberDID: WITNESS,
      topicID: secondTopic,
      chain: { chainID: secondID, kind: 'member' },
    })
    await f.store.subscribe({ subscriberDID: WITNESS, topicID: 'unbound' })
    await f.send(2)
    for (let i = 0; i < 2; i++) {
      await f.store.publish({
        senderDID: DID,
        topicID: secondTopic,
        payload: root.publicKey,
        chain: { chainID: secondID, kind: 'member', nodeID: secondRootID },
      })
      await f.store.publish({ senderDID: DID, topicID: 'unbound', payload: root.publicKey })
    }
    const channel = f.open()
    await until(() => channel.written.length >= 3)
    expect(new Set(channel.written.map((frame) => frame.sequenceID)).size).toBe(
      channel.written.length,
    )
    for (let i = 3; i < 6; i++) {
      channel.ack(channel.written.map((frame) => frame.sequenceID))
      await until(() => channel.written.length >= i + 1)
    }
    expect(new Set(channel.written.map((frame) => frame.sequenceID)).size).toBe(6)
    await f.send(5)
    await f.handlers['hub/v1/publish'](
      context({ topicID: secondTopic, node: secondRootID, payload: toB64(root.publicKey) }),
    )
    await f.handlers['hub/v1/publish'](
      context({ topicID: 'unbound', payload: toB64(root.publicKey) }),
    )
    const beforeTeardown = channel.written.length
    channel.abort.abort()
    await channel.done
    expect(f.registry.isOnline(WITNESS)).toBe(false)
    expect(channel.written).toHaveLength(beforeTeardown)
  })

  test('teardown during a version read prevents subsequent proof reads and writes', async () => {
    const base = createMemoryStore()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let armed = false
    let proofReads = 0
    const store: HubStore = {
      ...base,
      async getChainVersion(params) {
        const view = await base.getChainVersion(params)
        if (armed) {
          entered.resolve()
          await resume.promise
        }
        return view
      },
      async getProof(params) {
        proofReads++
        return base.getProof(params)
      },
    }
    const f = await fixture({ store })
    await f.send()
    const before = proofReads
    armed = true
    const channel = f.open()
    await entered.promise
    channel.abort.abort()
    await channel.done
    resume.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(proofReads).toBe(before)
    expect(channel.written).toEqual([])
  })

  test('a prove during startup triggers before pending-chain enumeration completes', async () => {
    const base = createMemoryStore()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const store: HubStore = {
      ...base,
      async listPendingChains(params) {
        entered.resolve()
        await resume.promise
        return base.listPendingChains(params)
      },
    }
    const f = await fixture({ store })
    await f.rotate()
    const ids = await f.send(2)
    const channel = f.open()
    await entered.promise
    await f.advance()
    await until(() => channel.written.length === 2)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(ids)
    resume.resolve()
  })

  test.each([undefined, null])(
    'missing or unknown member tag %s fails closed and reports',
    async (nodeID) => {
      const base = createMemoryStore()
      const reports: Array<unknown> = []
      let views = 0
      const store: HubStore = {
        ...base,
        async fetchPending(params) {
          const page = await base.fetchPending(params)
          return { ...page, messages: page.messages.map((message) => ({ ...message, nodeID })) }
        },
        async getChainView(params) {
          views++
          return base.getChainView(params)
        },
      }
      const f = await fixture({ store, onStoreError: (event) => reports.push(event) })
      await f.send()
      const channel = f.open()
      await until(() => reports.length === 1)
      expect(channel.written).toEqual([])
      expect(views).toBe(0)
      expect((await base.fetch({ recipientDID: WITNESS, limit: 50 })).messages).toHaveLength(1)
    },
  )

  test('reconnect ignores after for held frames proved while disconnected', async () => {
    const f = await fixture()
    const previous = f.open()
    await until(() => f.registry.isOnline(WITNESS))
    await f.rotate()
    const ids = await f.send(3)
    previous.abort.abort()
    await previous.done
    expect(previous.written).toEqual([])
    await f.advance()
    const channel = f.open(ids[2])
    await until(() => channel.written.length === 3)
    expect(channel.written.map((frame) => frame.sequenceID)).toEqual(ids)
  })
})

describe('channel receive credit', () => {
  test('timeout re-arms while credit is reserved before any frame becomes in flight', async () => {
    vi.useFakeTimers()
    let timeouts = 0
    const credit = new ReceiveCredit({
      frames: 1,
      bytes: 10,
      timeout: 20,
      onTimeout() {
        timeouts++
        if (timeouts === 2) credit.release(1)
      },
    })
    onTestFinished(() => {
      credit.close()
      vi.useRealTimers()
    })
    expect(await credit.acquire(1)).toBe(true)
    let acquired = false
    const waiter = Promise.resolve(credit.acquire(1)).then((ok) => {
      acquired = ok
    })
    await vi.advanceTimersByTimeAsync(20)
    expect(timeouts).toBe(1)
    expect(acquired).toBe(false)
    await vi.advanceTimersByTimeAsync(20)
    expect(timeouts).toBe(2)
    await waiter
    expect(acquired).toBe(true)
  })

  test('reserves atomically and wakes byte-limited waiters in FIFO order', async () => {
    const credit = new ReceiveCredit({ frames: 3, bytes: 10, timeout: 15000, onTimeout: () => {} })
    onTestFinished(() => credit.close())
    expect(await credit.acquire(6)).toBe(true)
    const order: Array<string> = []
    const large = Promise.resolve(credit.acquire(8)).then((ok) => {
      if (ok) order.push('large')
      return ok
    })
    const small = Promise.resolve(credit.acquire(1)).then((ok) => {
      if (ok) order.push('small')
      return ok
    })
    await Promise.resolve()
    expect(order).toEqual([])
    credit.release(6)
    expect(await large).toBe(true)
    expect(await small).toBe(true)
    expect(order).toEqual(['large', 'small'])
  })

  test('teardown releases all queued waiters and rejects later acquisitions', async () => {
    const credit = new ReceiveCredit({ frames: 1, bytes: 1, timeout: 15000, onTimeout: () => {} })
    expect(await credit.acquire(500)).toBe(true)
    const waiters = [credit.acquire(1), credit.acquire(1), credit.acquire(500)]
    credit.close()
    expect(await Promise.all(waiters)).toEqual([false, false, false])
    expect(await credit.acquire(1)).toBe(false)
    credit.release(500)
  })
})

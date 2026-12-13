import { type Kysely, sql } from '@hozon/db'
import { encodeSignedHubStatement, hubKeyPairFromSeed, signHubStatement } from '@kumiai/hub-chain'
import type { BoundRead, HubStore } from '@kumiai/hub-protocol'
import { createHandlers, HubClientRegistry } from '@kumiai/hub-server'
import { fromB64U, toB64 } from '@sozai/codec'
import { afterEach, describe, expect, onTestFinished, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { createHubStore } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { chainFixture, DID, rotationFixture } from './chainFixtures.js'
import { backends, hubTables } from './databases.js'

const READER = 'did:key:reader'
const SERVER = 'did:key:hub'
const NOW = 1_800_000_000

function barrier() {
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  onTestFinished(() => released.resolve())
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    async wait() {
      entered.resolve()
      await released.promise
    },
  }
}

type Barrier = { wait(): Promise<void> }

function context(param: Record<string, unknown>, did = DID): never {
  return { param, message: { payload: { iss: did } } } as never
}

async function until(check: () => boolean | Promise<boolean>) {
  await expect.poll(check, { timeout: 5000 }).toBe(true)
}

describe.each(backends())('chain receive SQL races ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  async function fixture(options: { receiveWindow?: number } = {}) {
    const open = await backend.createReopenable()
    const db = open()
    db.register(createHubStoreDefinition())
    const base = await getHubStore(db)
    const otherDB = open()
    otherDB.register(createHubStoreDefinition())
    const other = await getHubStore(otherDB)
    const gates: { proof?: Barrier; publish?: Barrier; page?: Barrier } = {}
    const pages: Array<{ from?: string; limit: number }> = []
    const store: HubStore = {
      ...base,
      async recordProof(params) {
        const gate = gates.proof
        delete gates.proof
        const result = await base.recordProof(params)
        await gate?.wait()
        return result
      },
      async publish(params) {
        const gate = gates.publish
        delete gates.publish
        const result = await base.publish(params)
        await gate?.wait()
        return result
      },
      async fetchPending(params) {
        const gate = gates.page
        delete gates.page
        const result = await base.fetchPending(params)
        pages.push(params)
        await gate?.wait()
        return result
      },
    }
    const errors: Array<unknown> = []
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      serverDID: SERVER,
      store,
      registry,
      now: () => NOW,
      receiveWindow: options.receiveWindow ?? 200,
      rateLimits: {
        perDID: { rate: 10000, burst: 10000 },
        perTopic: { rate: 10000, burst: 10000 },
      },
      onStoreError: (event) => errors.push(event),
    })
    const { chain, root, topicIDs } = chainFixture()
    const chainID = chain.chainID
    const topicID = topicIDs[2]
    await base.registerChain({ chain, root })
    for (const did of [DID, READER]) await base.recordProof({ chainID, did, nodeID: root.nodeID })
    await base.bindTopics({ chainID, did: DID, topicIDs: [topicID] })
    await base.subscribe({ subscriberDID: READER, topicID, chain: { chainID, kind: 'member' } })
    await base.subscribe({ subscriberDID: DID, topicID, chain: { chainID, kind: 'member' } })
    const rotation = rotationFixture({ chain, parent: root })
    let sealingNode = root.nodeID
    const rotate = async () => {
      await base.publish(rotation)
      await base.recordProof({ chainID, did: DID, nodeID: rotation.chain.child.nodeID })
      sealingNode = rotation.chain.child.nodeID
    }
    const advance = () => {
      const proof = encodeSignedHubStatement(
        signHubStatement({
          statement: {
            kind: 'proof',
            chainID: fromB64U(chainID),
            node: fromB64U(rotation.chain.child.nodeID),
            requesterDID: READER,
            audience: SERVER,
            issuedAt: NOW,
          },
          secretKey: hubKeyPairFromSeed(new Uint8Array(32).fill(20)).secretKey,
        }),
      )
      return handlers['hub/v1/chain/prove'](context({ proof: toB64(proof) }, READER))
    }
    const send = (node = sealingNode) =>
      handlers['hub/v1/publish'](
        context({
          topicID,
          node,
          payload: toB64(new Uint8Array([42])),
          retain: 'log',
        }),
      )
    function connect(after?: string) {
      const abort = new AbortController()
      const written: Array<string> = []
      let feed!: ReadableStreamDefaultController<{ ack: Array<string> }>
      const done = handlers['hub/v1/receive']({
        message: { payload: { iss: READER } },
        param: { after },
        signal: abort.signal,
        readable: new ReadableStream({
          start(controller) {
            feed = controller
          },
        }),
        writable: new WritableStream({
          write(frame) {
            written.push(frame.sequenceID)
          },
        }),
      } as never) as Promise<void>
      onTestFinished(async () => {
        abort.abort()
        await done
      })
      return { written, abort, done, ack: (ids: Array<string>) => feed.enqueue({ ack: ids }) }
    }
    async function read(): Promise<BoundRead> {
      const version = await base.getChainVersion({ chainID })
      const proof = await base.getProof({ chainID, did: READER })
      if (version == null || proof == null) throw new Error('Missing reader authority')
      return { chainID, expect: { version, proof: { did: READER, revision: proof.revision } } }
    }

    return {
      db,
      base,
      other,
      gates,
      pages,
      errors,
      registry,
      handlers,
      chainID,
      topicID,
      extraTopicID: topicIDs[3],
      root,
      rotation,
      rotate,
      advance,
      send,
      connect,
      read,
    }
  }

  test('proof during credit wait releases an older held row', async () => {
    const f = await fixture({ receiveWindow: 1 })
    await f.rotate()
    const X = await f.send()
    const Y = await f.send(f.root.nodeID)
    const Z = await f.send(f.root.nodeID)
    const channel = f.connect(Z.sequenceID)
    await until(() => channel.written.length === 1)
    expect(channel.written).toEqual([Y.sequenceID])
    expect(
      (await f.other.fetch({ recipientDID: READER })).messages.map((message) => message.sequenceID),
    ).toContain(X.sequenceID)
    await f.advance()
    channel.ack([Y.sequenceID])
    await until(() => channel.written.length === 2)
    expect(channel.written).toEqual([Y.sequenceID, X.sequenceID])
    expect(
      (await f.other.fetch({ recipientDID: READER })).messages.map((message) => message.sequenceID),
    ).toContain(X.sequenceID)
    await f.advance()
    channel.ack([X.sequenceID])
    await until(() => channel.written.length === 3)
    expect(channel.written).toEqual([Y.sequenceID, X.sequenceID, Z.sequenceID])
    expect(f.errors).toEqual([])
  })

  test('idle reaping preserves authorised pending but unsubscribe deletes it', async () => {
    const f = await fixture()
    const readable = await f.send()
    await f.rotate()
    const held = await f.send()
    await f.base.purgeSubscriptions({ olderThan: -1 })
    expect(await f.base.getSubscribers({ topicID: f.topicID })).toEqual([])
    await f.advance()
    const page = await f.base.fetchPending({
      recipientDID: READER,
      chainID: f.chainID,
      expect: (await f.read()).expect,
      limit: 50,
    })
    expect(page.messages.map((message) => message.sequenceID)).toEqual([
      readable.sequenceID,
      held.sequenceID,
    ])
    await f.base.subscribe({
      subscriberDID: READER,
      topicID: f.topicID,
      chain: { chainID: f.chainID, kind: 'member' },
    })
    await f.base.unsubscribe({ subscriberDID: READER, topicID: f.topicID })
    expect(
      await f.base.fetchPending({
        recipientDID: READER,
        chainID: f.chainID,
        expect: (await f.read()).expect,
        limit: 50,
      }),
    ).toMatchObject({ messages: [], cursor: null })
  })

  test('a prove committing between a live trigger and classification delivers the frame once', async () => {
    const f = await fixture()
    const channel = f.connect()
    await until(() => f.registry.isOnline(READER))
    const warm = await f.send()
    await until(() => channel.written.length === 1)
    await f.rotate()
    const page = barrier()
    f.gates.page = page
    const published = await f.send()
    await page.entered
    const proof = barrier()
    f.gates.proof = proof
    const proving = f.advance()
    await proof.entered
    expect((await f.base.getProof({ chainID: f.chainID, did: READER }))?.revision).toBe(2)
    proof.release()
    await proving
    page.release()
    await until(() => channel.written.length === 2)
    await f.advance()
    const sentinel = await f.send()
    await until(() => channel.written.length === 3)
    expect(channel.written).toEqual([warm.sequenceID, published.sequenceID, sentinel.sequenceID])
    expect(f.errors).toEqual([])
  })

  test('a publish committing during a pump page read is delivered once in chain order', async () => {
    const f = await fixture()
    await f.rotate()
    await f.advance()
    const ids: Array<string> = []
    for (let i = 0; i < 55; i++) ids.push((await f.send()).sequenceID)
    const page = barrier()
    f.gates.page = page
    const channel = f.connect()
    await page.entered
    const publish = barrier()
    f.gates.publish = publish
    const publishing = f.send()
    await publish.entered
    const pending = await f.other.fetchPending({
      recipientDID: READER,
      chainID: f.chainID,
      expect: (await f.read()).expect,
      limit: 100,
    })
    expect(pending.messages).toHaveLength(56)
    publish.release()
    ids.push((await publishing).sequenceID)
    page.release()
    await until(() => channel.written.length === ids.length)
    expect(channel.written).toEqual(ids)
    expect(f.pages.some((params) => params.from === ids[49] && params.limit === 50)).toBe(true)
    expect(f.errors).toEqual([])
  })

  test('reconnect with after past a held frame and a concurrent prove delivers it once', async () => {
    const f = await fixture()
    await f.rotate()
    const held = await f.send()
    const later = await f.send()
    const scanned = barrier()
    f.gates.page = scanned
    const previous = f.connect()
    await scanned.entered
    previous.abort.abort()
    scanned.release()
    await previous.done
    expect(previous.written).toEqual([])
    const page = barrier()
    f.gates.page = page
    const channel = f.connect(later.sequenceID)
    await page.entered
    await f.advance()
    page.release()
    await until(() => channel.written.length === 2)
    await f.advance()
    const sentinel = await f.send()
    await until(() => channel.written.length === 3)
    expect(channel.written).toEqual([held.sequenceID, later.sequenceID, sentinel.sequenceID])
    expect(f.errors).toEqual([])
  })

  test('concurrent publishes across chain topics preserve SQL pending pagination and receive order', async () => {
    const f = await fixture()
    await f.rotate()
    await f.advance()
    const topicID = f.extraTopicID
    await f.base.bindTopics({ chainID: f.chainID, did: DID, topicIDs: [topicID] })
    await f.base.subscribe({
      subscriberDID: DID,
      topicID,
      chain: { chainID: f.chainID, kind: 'member' },
    })
    await f.base.subscribe({
      subscriberDID: READER,
      topicID,
      chain: { chainID: f.chainID, kind: 'member' },
    })
    const channel = f.connect()
    await until(() => f.registry.isOnline(READER))
    const publish = barrier()
    f.gates.publish = publish
    const earliest = f.send()
    await publish.entered
    const results = await Promise.all(
      Array.from({ length: 64 }, (_, i) => {
        return f.handlers['hub/v1/publish'](
          context({
            topicID: i % 2 === 0 ? f.topicID : topicID,
            node: f.rotation.chain.child.nodeID,
            payload: toB64(new Uint8Array([i])),
            retain: 'log',
          }),
        )
      }),
    )
    await until(() => channel.written.length === 65)
    publish.release()
    const firstPublish = await earliest
    results.push(firstPublish)
    const expected = results.map((result) => result.sequenceID).sort()
    expect(new Set(expected).size).toBe(65)
    const first = await f.other.fetchPending({
      recipientDID: READER,
      chainID: f.chainID,
      expect: (await f.read()).expect,
      limit: 50,
    })
    expect(first.messages.map((frame) => frame.sequenceID)).toEqual(expected.slice(0, 50))
    expect(first.hasMore).toBe(true)
    expect(first.cursor).toBe(expected[49])
    const second = await f.other.fetchPending({
      recipientDID: READER,
      chainID: f.chainID,
      expect: (await f.read()).expect,
      limit: 50,
      from: first.cursor ?? undefined,
    })
    expect(second.messages.map((frame) => frame.sequenceID)).toEqual(expected.slice(49))
    expect(second.hasMore).toBe(false)
    expect(firstPublish.sequenceID).toBe(expected[0])
    const sentinel = await f.send()
    await until(() => channel.written.length === 66)
    expect(channel.written).toEqual([...expected, sentinel.sequenceID])
    expect(f.errors).toEqual([])
  })

  test.skipIf(backend.name !== 'postgres')(
    'publishes on separate chain topics become visible in sequence allocation order',
    async () => {
      const f = await fixture()
      await f.rotate()
      await f.advance()
      await f.base.bindTopics({ chainID: f.chainID, did: DID, topicIDs: [f.extraTopicID] })
      for (const subscriberDID of [DID, READER]) {
        await f.base.subscribe({
          subscriberDID,
          topicID: f.extraTopicID,
          chain: { chainID: f.chainID, kind: 'member' },
        })
      }
      const channel = f.connect()
      await until(() => f.registry.isOnline(READER))
      const tables = await hubTables(f.db)
      const firstCommit = barrier()
      const secondCommit = barrier()
      const holderPID = Promise.withResolvers<number>()
      const publishing = []
      publishing.push(
        tables.transaction().execute(async (trx) => {
          const result = await createHubStore({ db: trx, adapter: f.db.adapter }).publish({
            senderDID: DID,
            topicID: f.topicID,
            payload: new Uint8Array([42]),
            retain: 'log',
            chain: { chainID: f.chainID, kind: 'member', nodeID: f.rotation.chain.child.nodeID },
          })
          const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx)
          const row = rows[0]
          if (row == null) throw new Error('Missing sequence lock holder backend')
          holderPID.resolve(row.pid)
          await firstCommit.wait()
          return result
        }),
      )
      void publishing[0]?.catch(holderPID.reject)
      try {
        const pid = await holderPID.promise
        await firstCommit.entered
        publishing.push(
          tables.transaction().execute(async (trx) => {
            const result = await createHubStore({ db: trx, adapter: f.db.adapter }).publish({
              senderDID: DID,
              topicID: f.extraTopicID,
              payload: new Uint8Array([43]),
              retain: 'log',
              chain: { chainID: f.chainID, kind: 'member', nodeID: f.rotation.chain.child.nodeID },
            })
            await secondCommit.wait()
            return result
          }),
        )
        await expect
          .poll(
            async () => {
              const { rows } = await sql<{ query: string }>`
              SELECT query FROM pg_stat_activity
              WHERE ${pid} = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock'
            `.execute(tables)
              return rows.map((row) => row.query)
            },
            { timeout: 5000 },
          )
          .toEqual([expect.stringContaining('hub_sequence')])
        expect(channel.written).toEqual([])
        expect(
          (
            await f.other.fetchPending({
              recipientDID: READER,
              chainID: f.chainID,
              expect: (await f.read()).expect,
              limit: 50,
            })
          ).messages,
        ).toEqual([])
        firstCommit.release()
        const first = await publishing[0]
        await secondCommit.entered
        if (first == null) throw new Error('Missing first publish result')
        expect(
          (
            await f.other.fetchPending({
              recipientDID: READER,
              chainID: f.chainID,
              expect: (await f.read()).expect,
              limit: 50,
            })
          ).messages.map((frame) => frame.sequenceID),
        ).toEqual([first.sequenceID])
        secondCommit.release()
        const second = await publishing[1]
        if (second == null) throw new Error('Missing second publish result')
        expect(first.sequenceID < second.sequenceID).toBe(true)
        const expected = [first.sequenceID, second.sequenceID]
        const page = await f.other.fetchPending({
          recipientDID: READER,
          chainID: f.chainID,
          expect: (await f.read()).expect,
          limit: 1,
        })
        expect(page.messages.map((frame) => frame.sequenceID)).toEqual([first.sequenceID])
        expect(page.hasMore).toBe(true)
        expect(page.cursor).toBe(first.sequenceID)
        const next = await f.other.fetchPending({
          recipientDID: READER,
          chainID: f.chainID,
          expect: (await f.read()).expect,
          from: page.cursor ?? undefined,
          limit: 50,
        })
        expect(next.messages.map((frame) => frame.sequenceID)).toEqual(expected)
        expect(next.hasMore).toBe(false)
        const sentinel = await f.send()
        await until(() => channel.written.length === 3)
        expect(channel.written).toEqual([...expected, sentinel.sequenceID])
        expect(f.errors).toEqual([])
      } finally {
        firstCommit.release()
        secondCommit.release()
        await Promise.allSettled(publishing)
      }
    },
  )

  test.runIf(backend.name === 'postgres')(
    'bound reads refuse a weaker caller transaction',
    async () => {
      const f = await fixture()
      await f.send()
      const read = await f.read()
      const tables = await hubTables(f.db)
      await tables.transaction().execute(async (trx) => {
        const store = createHubStore({ db: trx, adapter: f.db.adapter })
        const message = 'A bound read needs a repeatable read transaction'
        await expect(
          store.fetchTopic({ subscriberDID: READER, topicID: f.topicID, read }),
        ).rejects.toThrow(message)
        await expect(
          store.fetchTopic({
            subscriberDID: READER,
            topicID: f.rotation.topicID,
            liveHead: { ...read, node: f.rotation.chain.parentID },
          }),
        ).rejects.toThrow(message)
        await expect(
          store.fetchPending({
            recipientDID: READER,
            chainID: f.chainID,
            expect: read.expect,
            limit: 2,
          }),
        ).rejects.toThrow(message)
        await store.subscribe({ subscriberDID: READER, topicID: 'caller-unbound' })
        await store.publish({
          senderDID: DID,
          topicID: 'caller-unbound',
          payload: new Uint8Array([1]),
          retain: 'log',
        })
        expect(
          (await store.fetchTopic({ subscriberDID: READER, topicID: 'caller-unbound' })).messages,
        ).toHaveLength(1)
      })
    },
  )

  test('bound fetchTopic in a repeatable read caller transaction keeps one snapshot while publish trim and prove commit', async () => {
    const f = await fixture()
    const first = await f.send()
    const second = await f.send()
    const read = await f.read()
    const params = { subscriberDID: READER, topicID: f.topicID, read }
    const before = await f.base.fetchTopic(params)
    const gate = barrier()
    const selected = new WeakSet<object>()
    let paused = false
    const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
      transformQuery({ node, queryId }) {
        if (
          !paused &&
          node.kind === 'SelectQueryNode' &&
          JSON.stringify(node).includes('hub_node_removals')
        ) {
          selected.add(queryId)
          paused = true
        }
        return node
      },
      async transformResult({ queryId, result }) {
        if (selected.has(queryId)) await gate.wait()
        return result
      },
    }
    const tables = await hubTables(f.db)
    const reading = tables
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const reader = createHubStore({ db: trx.withPlugin(plugin), adapter: f.db.adapter })
        return await reader.fetchTopic(params)
      })
    await gate.entered
    try {
      await f.other.trim({ topicID: f.topicID, before: second.sequenceID })
      await f.other.publish(f.rotation)
      await f.other.recordProof({
        chainID: f.chainID,
        did: DID,
        nodeID: f.rotation.chain.child.nodeID,
      })
      const third = await f.other.publish({
        senderDID: DID,
        topicID: f.topicID,
        payload: new Uint8Array([43]),
        retain: 'log',
        chain: { chainID: f.chainID, kind: 'member', nodeID: f.rotation.chain.child.nodeID },
      })
      await f.other.recordProof({
        chainID: f.chainID,
        did: READER,
        nodeID: f.rotation.chain.child.nodeID,
      })
      gate.release()
      expect(await reading).toEqual(before)
      expect(before.messages.map((frame) => frame.sequenceID)).toEqual([
        first.sequenceID,
        second.sequenceID,
      ])
      const after = await f.base.fetchTopic({ ...params, read: await f.read() })
      expect(after.messages.map((frame) => frame.sequenceID)).toEqual([
        second.sequenceID,
        third.sequenceID,
      ])
      expect(after.head).toBe(third.sequenceID)
      expect(after.oldest).toBe(second.sequenceID)
      expect(after.gap).toBe(true)
    } finally {
      gate.release()
      await reading
    }
  })
})

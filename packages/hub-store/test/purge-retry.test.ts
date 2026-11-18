import type { Kysely } from '@hozon/db'
import type { HubStoreEvents } from '@kumiai/hub-protocol'
import { defer } from '@sozai/async'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { createHubStore } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { backends, hubTables } from './databases.js'

const backend = backends().find((backend) => backend.name === 'node-sqlite')
if (backend == null) throw new Error('Expected node-sqlite backend')
const sqlite = backend
const topicID = 'topic:purge-retry'
const subscriberDID = 'did:test:reader'

async function createFixture(onMinimum: () => void | Promise<void>) {
  const open = await sqlite.createReopenable()
  const readerDB = open()
  const purgerDB = open()
  const definition = createHubStoreDefinition({ defaultRetention: 0 })
  readerDB.register(definition)
  purgerDB.register(definition)
  const reader = await getHubStore(readerDB)
  const tables = await hubTables(purgerDB)
  const selected = new WeakSet<object>()
  const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
    transformQuery({ node, queryId }) {
      if (node.kind === 'SelectQueryNode' && JSON.stringify(node).includes('"func":"min"'))
        selected.add(queryId)
      return node
    },
    async transformResult({ queryId, result }) {
      if (selected.has(queryId)) await onMinimum()
      return result
    },
  }
  const purger = createHubStore({ db: tables.withPlugin(plugin), adapter: purgerDB.adapter })
  const events: Array<HubStoreEvents['purge']> = []
  purger.events.on('purge', (event) => {
    events.push(event)
  })
  await reader.subscribe({ subscriberDID, topicID, retention: 0 })
  return {
    reader,
    purger,
    events,
    publish: async (time: number, retain: 'log' | 'mailbox') => {
      vi.setSystemTime(time)
      return (
        await reader.publish({
          senderDID: 'did:test:sender',
          topicID,
          payload: new Uint8Array([1]),
          retain,
        })
      ).sequenceID
    },
  }
}

describe('SQLite purge retries', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }))
  afterEach(async () => {
    vi.useRealTimers()
    await sqlite.cleanup()
  })

  test('retention increase before retry preserves frames and deliveries without a removal event', async () => {
    const reached = defer<void>()
    const released = defer<void>()
    let attempts = 0
    const f = await createFixture(async () => {
      attempts++
      if (attempts === 1) {
        reached.resolve()
        await released.promise
      }
    })
    const log = await f.publish(1000, 'log')
    vi.setSystemTime(12000)
    const pending = f.purger.purge({ olderThan: 0 })
    void pending.catch(() => {})
    try {
      await reached.promise
      await f.reader.subscribe({ subscriberDID, topicID, retention: 60 })
      const mailbox = await f.publish(12000, 'mailbox')
      // A retry must retain the original sweep time even when the clock advances.
      vi.setSystemTime(90000)
      released.resolve()
      expect(await pending).toEqual([])
      expect(attempts).toBe(2)
      expect(f.events).toEqual([])
      const page = await f.reader.fetchTopic({ subscriberDID, topicID })
      expect(page.messages.map((message) => message.sequenceID)).toEqual([log])
      expect(page).toMatchObject({ head: log, oldest: log, gap: false })
      const deliveries = await f.reader.fetch({ recipientDID: subscriberDID })
      expect(deliveries.messages.map((message) => message.sequenceID)).toEqual([log, mailbox])
    } finally {
      released.resolve()
      await Promise.allSettled([pending])
    }
  })

  test('repeated snapshot conflicts terminate with the original error', async () => {
    const conflicts = Array.from({ length: 8 }, (_, attempt) =>
      Object.assign(new Error(`snapshot conflict ${attempt}`), { errcode: 517 }),
    )
    const runaway = new Error('purge exceeded the conflict injection safety limit')
    let attempts = 0
    const f = await createFixture(() => {
      attempts++
      // Fail by identity instead of hanging the suite if the retry bound is removed.
      if (attempts > conflicts.length) throw runaway
      throw conflicts[attempts - 1]
    })
    const log = await f.publish(1000, 'log')
    vi.setSystemTime(12000)
    await expect(f.purger.purge({ olderThan: 0 })).rejects.toBe(conflicts[2])
    expect(attempts).toBe(3)
    expect(f.events).toEqual([])
    const deliveries = await f.reader.fetch({ recipientDID: subscriberDID })
    expect(deliveries.messages.map((message) => message.sequenceID)).toEqual([log])
  })

  test('conflict then success removes exactly the expected frames with one event', async () => {
    const conflict = Object.assign(new Error('snapshot conflict'), { errcode: 517 })
    let attempts = 0
    const f = await createFixture(() => {
      if (++attempts === 1) throw conflict
    })
    const prefix = await f.publish(1000, 'log')
    const mailbox = await f.publish(1000, 'mailbox')
    const retained = await f.publish(10000, 'log')
    const later = await f.publish(1000, 'log')
    vi.setSystemTime(12000)
    expect(await f.purger.purge({ olderThan: 5 })).toEqual([prefix, mailbox])
    expect(attempts).toBe(2)
    expect(f.events).toEqual([{ sequenceIDs: [prefix, mailbox] }])
    const page = await f.reader.fetchTopic({ subscriberDID, topicID })
    expect(page.messages.map((message) => message.sequenceID)).toEqual([retained, later])
    const deliveries = await f.reader.fetch({ recipientDID: subscriberDID })
    expect(deliveries.messages.map((message) => message.sequenceID)).toEqual([retained, later])
  })
})

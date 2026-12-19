import type { Kysely } from '@hozon/db'
import type { HubStore } from '@kumiai/hub-protocol'
import { afterEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { createHubStore, type HubStoreOptions } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { backends, hubTables, icuBackend } from './databases.js'

const runners = backends()
const icu = icuBackend()
if (icu != null) runners.push(icu)

const SENDER = 'did:test:sender'
const READER = 'did:test:reader'

describe.each(runners)('purge topic selection ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  async function setup(options: HubStoreOptions = {}) {
    const db = await backend.open()
    db.register(createHubStoreDefinition())
    await getHubStore(db)
    const tables = await hubTables(db)
    let time = 0
    let afterSelection: (() => Promise<unknown>) | undefined
    const opened: Array<string> = []
    const selections = new WeakSet<object>()
    const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
      transformQuery({ node, queryId }) {
        const encoded = JSON.stringify(node)
        if (node.kind === 'SelectQueryNode') {
          if (encoded.includes('"name":"firstKept"'))
            opened.push(encoded.match(/"value":"(topic:[^"]+)"/)?.[1] ?? 'unknown')
          if (encoded.includes('"name":"oldest"')) selections.add(queryId)
        }
        return node
      },
      async transformResult({ queryId, result }) {
        if (selections.has(queryId)) {
          const run = afterSelection
          afterSelection = undefined
          await run?.()
        }
        return result
      },
    }
    const settings = { defaultRetention: 0, ...options, now: () => time }
    const writer = createHubStore({ db: tables, adapter: db.adapter, options: settings })
    const purger = createHubStore({
      db: tables.withPlugin(plugin),
      adapter: db.adapter,
      options: settings,
    })
    const publish = async ({
      store = writer,
      topicID,
      storedAt,
      retain = 'log',
    }: {
      store?: HubStore
      topicID: string
      storedAt: number
      retain?: 'log' | 'mailbox'
    }) => {
      time = storedAt
      return (
        await store.publish({ senderDID: SENDER, topicID, payload: new Uint8Array([1]), retain })
      ).sequenceID
    }
    return {
      writer,
      purger,
      publish,
      opened,
      setTime: (value: number) => {
        time = value
      },
      onSelected: (run: () => Promise<unknown>) => {
        afterSelection = run
      },
    }
  }

  test('opens only the topics that have a frame to remove', async () => {
    const { writer, purger, publish, opened, setTime } = await setup()
    for (const [topicID, retention] of [
      ['topic:held', 100],
      ['topic:held-expired', 35],
      ['topic:mailbox', 0],
      ['topic:skewed-mailbox', 0],
    ] as const)
      await writer.subscribe({ subscriberDID: READER, topicID, retention })
    await publish({ topicID: 'topic:z-log', storedAt: 20_000 })
    await publish({ topicID: 'topic:held', storedAt: 10_000 })
    await publish({ topicID: 'topic:held-expired', storedAt: 15_000 })
    await publish({ topicID: 'topic:mailbox', storedAt: 10_000, retain: 'mailbox' })
    await publish({ topicID: 'topic:a-fresh', storedAt: 20_001 })
    await publish({ topicID: 'topic:skewed', storedAt: 40_000 })
    await publish({ topicID: 'topic:skewed', storedAt: 10_000 })
    await publish({ topicID: 'topic:skewed-mailbox', storedAt: 40_000 })
    await publish({ topicID: 'topic:skewed-mailbox', storedAt: 10_000, retain: 'mailbox' })
    setTime(50_000)
    expect(await purger.purge({ olderThan: 30 })).toEqual([
      '000000000001',
      '000000000003',
      '000000000004',
      '000000000009',
    ])
    expect(opened).toEqual([
      'topic:held-expired',
      'topic:mailbox',
      'topic:skewed-mailbox',
      'topic:z-log',
    ])
    opened.length = 0
    expect(await purger.purge({ olderThan: 30 })).toEqual([])
    expect(opened).toEqual([])
  })

  test('the default retention bounds the selection', async () => {
    const { purger, publish, opened, setTime } = await setup({ defaultRetention: 100 })
    const first = await publish({ topicID: 'topic:log', storedAt: 10_000 })
    setTime(109_999)
    expect(await purger.purge({ olderThan: 30 })).toEqual([])
    expect(opened).toEqual([])
    setTime(110_000)
    expect(await purger.purge({ olderThan: 30 })).toEqual([first])
    expect(opened).toEqual(['topic:log'])
  })

  test('a frame removed after the selection is not reported', async () => {
    const { writer, purger, publish, onSelected, setTime } = await setup()
    const events: Array<Array<string>> = []
    purger.events.on('purge', ({ sequenceIDs }) => {
      events.push(sequenceIDs)
    })
    const topicID = 'topic:log'
    await publish({ topicID, storedAt: 10_000 })
    const kept = await publish({ topicID, storedAt: 40_000 })
    await writer.subscribe({ subscriberDID: READER, topicID })
    setTime(50_000)
    onSelected(() => writer.trim({ topicID, before: kept }))
    expect(await purger.purge({ olderThan: 30 })).toEqual([])
    expect(events).toEqual([])
    expect(await writer.fetchTopic({ subscriberDID: READER, topicID })).toMatchObject({
      messages: [{ sequenceID: kept }],
      oldest: kept,
      gap: true,
    })
  })

  test('frames published after the selection are judged inside the lock', async () => {
    const { writer, purger, publish, onSelected, setTime } = await setup()
    const topicID = 'topic:log'
    const expired = await publish({ topicID, storedAt: 10_000 })
    await writer.subscribe({ subscriberDID: READER, topicID })
    setTime(50_000)
    const late: Array<string> = []
    onSelected(async () => {
      for (const storedAt of [10_000, 45_000, 10_000])
        late.push(await publish({ topicID, storedAt }))
    })
    expect(await purger.purge({ olderThan: 30 })).toEqual([expired, late[0]])
    const page = await writer.fetchTopic({ subscriberDID: READER, topicID })
    expect(page.messages.map((message) => message.sequenceID)).toEqual(late.slice(1))
  })
})

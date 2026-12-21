import { afterEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { backends, hubTables } from './databases.js'

describe.each(backends())('durable discovery ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  test('ownership survives reaping and reopening and clears deliveries without subscriptions', async () => {
    const reopen = await backend.createReopenable()
    const db = reopen()
    db.register(createHubStoreDefinition({ now: () => 1000 }))
    const first = await getHubStore(db)
    await first.subscribe({ subscriberDID: 'reader', topicID: 'discovery' })
    const frame = await first.publish({
      senderDID: 'sender',
      topicID: 'discovery',
      payload: new Uint8Array([1]),
      retain: 'mailbox',
    })
    await first.purgeSubscriptions({ olderThan: -1 })
    expect(await first.getSubscribers({ topicID: 'discovery' })).toEqual([])
    await first.subscribe({ subscriberDID: 'owner', topicID: 'discovery', discovery: 'owner' })
    expect((await first.fetch({ recipientDID: 'reader' })).messages).toEqual([])
    const tables = await hubTables(db)
    expect(
      await tables
        .selectFrom('hub_messages')
        .selectAll()
        .where('sequence_id', '=', frame.sequenceID)
        .execute(),
    ).toEqual([])
    await first.purgeSubscriptions({ olderThan: -1 })
    expect(await first.getDiscoveryOwner({ topicID: 'discovery' })).toBe('owner')
    await db.close()
    const nextDB = reopen()
    nextDB.register(createHubStoreDefinition())
    const next = await getHubStore(nextDB)
    expect(await next.getDiscoveryOwner({ topicID: 'discovery' })).toBe('owner')
  })

  test.skipIf(backend.name !== 'postgres')(
    'a claim racing another subscribe leaves only its owner',
    async () => {
      const reopen = await backend.createReopenable()
      const firstDB = reopen()
      firstDB.register(createHubStoreDefinition())
      const first = await getHubStore(firstDB)
      const secondDB = reopen()
      secondDB.register(createHubStoreDefinition())
      const second = await getHubStore(secondDB)
      for (let index = 0; index < 10; index++) {
        const topicID = `discovery-${index}`
        await Promise.allSettled([
          first.subscribe({ subscriberDID: 'owner', topicID, discovery: 'owner' }),
          second.subscribe({ subscriberDID: 'reader', topicID, discovery: 'other' }),
        ])
        expect(await first.getSubscribers({ topicID })).toEqual(['owner'])
      }
    },
  )
})

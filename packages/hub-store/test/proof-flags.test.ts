import { afterEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { createHubStore } from '../src/store.js'
import { chainFixture, DID } from './chainFixtures.js'
import { backends, hubTables } from './databases.js'

describe.each(backends())('proof flags ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  test.each([undefined, 0, 1, 2])('only numeric 1 grants authority (%s)', async (flag) => {
    const db = await backend.open()
    db.register(createHubStoreDefinition())
    const store = await getHubStore(db)
    const { chain, root } = chainFixture()
    await store.registerChain({ chain, root })
    await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID })
    const tables = await hubTables(db)
    const reader = createHubStore({
      adapter: db.adapter,
      db: tables.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => ({
          ...result,
          rows: result.rows.map((row) => ({ ...row, epoch_proven: flag, rendezvous: flag })),
        }),
      }),
    })
    expect(await reader.getProof({ chainID: chain.chainID, did: DID })).toEqual({
      chainID: chain.chainID,
      did: DID,
      epochProven: flag === 1,
      rendezvous: flag === 1,
      revision: 1,
    })
  })
})

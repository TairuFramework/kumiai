import { testHubChainConformance } from '@kumiai/hub-conformance'
import { afterEach, describe, inject } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { createPostgresBackend } from './databases.js'

const url = inject('postgresICUURL')
const backend = url == null ? null : createPostgresBackend(async () => url)

describe.skipIf(backend == null)('chain authority with ICU English collation', () => {
  afterEach(async () => {
    await backend?.cleanup()
  })

  testHubChainConformance({
    createStore: async (options) => {
      if (backend == null) throw new Error('ICU database is unavailable')
      const db = await backend.open()
      db.register(createHubStoreDefinition(options))
      return await getHubStore(db)
    },
  })
})

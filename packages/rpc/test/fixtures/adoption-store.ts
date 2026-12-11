import { isDeepStrictEqual } from 'node:util'
import { deserialize, serialize } from 'node:v8'

import type { AdoptionObligations, AdoptionRecord } from '../../src/index.js'

export function createAdoptionStore() {
  let bytes = serialize([])
  let failPut = false
  let failClear = false
  function open(): AdoptionObligations {
    const read = (): Array<AdoptionRecord> => structuredClone(deserialize(bytes))
    return {
      async put(value) {
        if (failPut) throw new Error('write failed')
        const records = read()
        const prior = records.find((row) => row.publishID === value.publishID)
        if (prior != null && !isDeepStrictEqual(prior, value)) throw new Error('conflict')
        if (prior == null) records.push(value)
        bytes = serialize(records)
      },
      async list() {
        return read()
      },
      async clear(publishID) {
        if (failClear) throw new Error('clear failed')
        bytes = serialize(read().filter((row) => row.publishID !== publishID))
      },
    }
  }
  return {
    port: open(),
    restart: open,
    refusePut: () => {
      failPut = true
    },
    refuseClear: () => {
      failClear = true
    },
  }
}

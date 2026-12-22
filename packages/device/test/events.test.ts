import { expect, test } from 'vitest'

import { HubUnavailableError } from '../src/errors.js'
import { copyDeviceEvent } from '../src/events.js'

for (const name of ['groupFailed', 'hubStatus', 'deliveryStalled']) {
  for (const error of [
    new HubUnavailableError('https://hub.example/'),
    new Error('failed', { cause: { fn: () => {} } }),
  ]) {
    test(`${name} copies event data and retains ${error.constructor.name}`, () => {
      expect.assertions(3)
      const data = { groupID: 'group', values: [1, 2] }
      const event =
        name === 'hubStatus'
          ? { hubURL: 'https://hub.example/', status: { type: 'disconnected', error, data } }
          : { error, data }
      const copy = copyDeviceEvent(event)
      if (event.status != null && copy.status != null) {
        expect(copy.status.error).toBe(error)
        expect(copy.status.data).toEqual(data)
        expect(copy.status.data).not.toBe(data)
      } else if ('error' in copy) {
        expect(copy.error).toBe(error)
        expect(copy.data).toEqual(data)
        expect(copy.data).not.toBe(data)
      }
    })
  }
}

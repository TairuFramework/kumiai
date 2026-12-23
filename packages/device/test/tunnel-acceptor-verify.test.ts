import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { createServedTunnels, setupTunnelHost } from './fixtures/tunnel-host.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'
import { until, useFakeClock } from './fixtures/turns.js'

const failures = vi.hoisted(() => ({ left: 0 }))
vi.mock('@kumiai/mls', async (importOriginal) => {
  const original = await importOriginal<typeof import('@kumiai/mls')>()
  return {
    ...original,
    readTunnelOpen: async (params: Parameters<typeof original.readTunnelOpen>[0]) => {
      const request = await original.readTunnelOpen(params)
      return {
        ...request,
        verify: async () => {
          if (failures.left-- > 0) throw new Error('the credentials cannot be checked now')
          await request.verify()
        },
      }
    },
  }
})

beforeEach(() => useFakeClock())
afterEach(() => {
  vi.useRealTimers()
})

test('an opening that could not be checked is read again when it is repeated', async () => {
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  failures.left = 1
  const knock = await f.knock(1)
  await f.settled()
  await until(() => failures.left === 0)
  expect(knock.answers).toEqual([])
  await knock.send()
  await until(() => knock.answers.length === 1)
  await f.stop()
})

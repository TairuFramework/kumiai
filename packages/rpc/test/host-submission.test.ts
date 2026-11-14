import { expect, test } from 'vitest'

import { createMemoryHostDatabase } from './fixtures/host-db.js'

test('portable host double fences after asynchronous preparation without publishing refused bytes', async () => {
  const db = createMemoryHostDatabase()
  await db.saveState('host', new Uint8Array([1]))
  const before = await db.snapshot('host')
  const version = db.writeVersion('host')
  let observing = true
  let fences = 0
  db.seam('before-save', async () => {
    await Promise.resolve()
    observing = false
  })
  const result = await db
    .saveState('host', new Uint8Array([2]), undefined, {
      fence() {
        fences++
        if (!observing) throw new Error('observation lost')
      },
    })
    .catch((error: unknown) => error)
  expect(result).toBeInstanceOf(Error)
  expect(fences).toBe(1)
  expect(await db.snapshot('host')).toEqual(before)
  expect(db.writeVersion('host')).toBe(version)
})

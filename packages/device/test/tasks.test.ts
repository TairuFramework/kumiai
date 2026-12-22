import { expect, test } from 'vitest'

import { DeviceDisposedError } from '../src/errors.js'
import { createTaskScope } from '../src/tasks.js'

test('closing aborts work, refuses new work, and waits for running tasks', async () => {
  const scope = createTaskScope()
  let finish = () => {}
  const task = scope.run(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      }),
  )
  scope.close()
  expect(scope.signal.aborted).toBe(true)
  await expect(scope.run(async () => {})).rejects.toBeInstanceOf(DeviceDisposedError)
  let settled = false
  const drain = scope.settled().then(() => {
    settled = true
  })
  await Promise.resolve()
  expect(settled).toBe(false)
  finish()
  await task
  await drain
  expect(settled).toBe(true)
})

test('completed task failures are not retained', async () => {
  const scope = createTaskScope()
  const error = new Error('work failed')
  await expect(
    scope.run(async () => {
      throw error
    }),
  ).rejects.toBe(error)
  await expect(scope.settled()).resolves.toEqual([])
})

test('closing retains failures from work still running', async () => {
  const scope = createTaskScope()
  const pending = Promise.withResolvers<void>()
  const task = scope.run(() => pending.promise)
  scope.close()
  const error = new Error('in flight')
  pending.reject(error)
  await expect(task).rejects.toBe(error)
  await expect(scope.settled()).resolves.toEqual([error])
})

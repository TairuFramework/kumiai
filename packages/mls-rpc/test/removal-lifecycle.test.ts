import {
  type AdmissionContext,
  bindRemovalLifecycle,
  type CoverageToken,
  EvictionRefused,
  type EvictionReport,
  StorageOutcomeUnknownError,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { entryCapability } from '../src/entry-capability.js'
import type { AdmissionExecution } from '../src/registry/admission-configuration.js'
import type { RegistryControlBatchEntry } from '../src/registry/control-batch.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { runRemovalBatch } from '../src/removal.js'
import { createRegistryFixture } from './fixtures/registry.js'

async function fixture() {
  const groupID = crypto.randomUUID()
  const f = await createRegistryFixture({
    mode: 'double',
    groupID,
    setup: 'seeded',
    backgroundMaintenance: 'gated',
  })
  const key = { groupID, incarnation: 1 }
  const entry = entryCapability(f.device.groups)
  if (entry === null) throw new Error('Missing entry')
  await f.registry.sourceWire(key)
  const executor = registrySourceExecutor(f.registry).executor
  const report: EvictionReport = {
    key,
    transition: 'removal',
    path: 'received',
    lifecycleGeneration: 0,
    fromEpoch: 0,
    toEpoch: 0,
    removal: true,
    evicted: [0],
  }
  const tokens = new Set<CoverageToken>()
  const admission: AdmissionContext = {
    admit: (report) => {
      const token: CoverageToken = {
        ...report,
        basis: 'coverage',
        version: 0,
        observationHealth: 0,
        durable: { writeVersion: entry.writeVersion(groupID), retainedIngress: 0 },
      }
      tokens.add(token)
      return token
    },
    settled: vi.fn((token) => {
      tokens.delete(token)
    }),
    validate: (token, context) =>
      tokens.has(token) && context.startVersion(groupID) === token.durable.writeVersion,
  }
  const lifecycle = bindRemovalLifecycle(admission, {
    captureCancel: () => () => {},
    prepare: vi.fn(async (_token, work) => work?.() ?? { remaining: 0 }),
    close: vi.fn(),
    settled: vi.fn(),
    retry: vi.fn(),
  })
  const batch: RegistryControlBatchEntry = {
    key,
    registry: f.registry,
    entryLabelKey: {},
    run: async () => {
      throw new Error('Unused adapter entry')
    },
  }
  const run = (work: (execution: AdmissionExecution) => Promise<string>) =>
    runRemovalBatch({ batch, admission, run: work })
  const select = (execution: AdmissionExecution, selected = report) => {
    const token = execution.admission?.admit(selected)
    if (token == null) throw new Error('Admission refused')
    expect(
      execution.admission?.validate(token, { startVersion: () => entry.writeVersion(groupID) }),
    ).toBe(true)
    return token
  }
  const refuse = async (execution: AdmissionExecution) => {
    select(execution)
    execution.fenceRefused = () => true
    throw new Error('Current root fence refused')
  }
  const close = async () => {
    lifecycle.dispose()
    await f.close()
  }
  return {
    f,
    key,
    entry,
    executor,
    report,
    tokens,
    admission,
    lifecycle,
    batch,
    run,
    select,
    refuse,
    close,
  }
}

test('quiesce rejection settles its token; retry quiesces and prepares before submission', async () => {
  const f = await fixture()
  const events: Array<string> = []
  const registryPrepare = vi.spyOn(f.f.registry, 'prepareStoredOpened')
  const other = await f.executor.quiesce(f.key, 'other', { owner: {} })
  const acquire = f.executor.quiesce.bind(f.executor)
  const quiesce = vi.spyOn(f.executor, 'quiesce').mockImplementation(async (...args) => {
    events.push('quiesce')
    return acquire(...args)
  })
  vi.mocked(f.lifecycle.prepare).mockImplementation(async (_token, work) => {
    events.push('prepare')
    return work?.() ?? { remaining: 0 }
  })
  const work = async (execution: AdmissionExecution) => {
    f.select(execution)
    events.push('submit')
    execution.submit?.close?.()
    return 'committed'
  }
  try {
    const version = f.entry.writeVersion(f.key.groupID)
    await expect(f.run(work)).rejects.toMatchObject({ name: 'GroupQuiescedError' })
    expect(f.tokens.size, 'rejected quiesce releases admission').toBe(0)
    other.release()
    expect(f.entry.writeVersion(f.key.groupID)).toBe(version)
    await expect(f.run(work)).resolves.toBe('committed')
    expect(events).toEqual(['quiesce', 'quiesce', 'prepare', 'submit'])
    expect(
      registryPrepare,
      'quiet preparation runs through the registry',
    ).toHaveBeenCalledExactlyOnceWith(f.key)
    expect(quiesce).toHaveBeenCalledTimes(2)
    expect(f.executor.quiescing(f.key)).toBeNull()
  } finally {
    other.release()
    vi.restoreAllMocks()
    await f.close()
  }
})

for (const unknown of [false, true]) {
  test(`submitted error keeps plaintext held until proof (ambiguous=${unknown})`, async () => {
    const f = await fixture()
    const error = unknown
      ? new StorageOutcomeUnknownError('Unproven outcome')
      : new Error('Proven rollback')
    try {
      await expect(
        f.run(async (execution) => {
          f.select(execution)
          execution.submit?.close?.()
          throw error
        }),
      ).rejects.toBe(error)
      if (unknown) expect(f.lifecycle.settled).not.toHaveBeenCalled()
      else expect(f.lifecycle.settled).toHaveBeenCalledExactlyOnceWith(false)
      expect(f.executor.quiescing(f.key)).toBeNull()
    } finally {
      await f.close()
    }
  })
}

test('a marker from a released attempt cannot classify a later pre-work failure', async () => {
  const f = await fixture()
  try {
    await expect(f.run(f.refuse)).rejects.toBeInstanceOf(EvictionRefused)
    expect(f.executor.quiescing(f.key)).not.toBeNull()
    vi.mocked(f.lifecycle.retry).mockClear()
    const failure = new Error('Next attempt failed before work')
    await expect(
      f.run(async (execution) => {
        f.select(execution)
        throw failure
      }),
    ).rejects.toBe(failure)
    expect(f.executor.quiescing(f.key)).toBeNull()
    expect(f.lifecycle.retry).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

test('a retained lease is released when the next pass does not reselect its transition', async () => {
  const f = await fixture()
  try {
    await expect(f.run(f.refuse)).rejects.toBeInstanceOf(EvictionRefused)
    expect(f.executor.quiescing(f.key)).not.toBeNull()
    await expect(f.run(async () => 'no transition')).resolves.toBe('no transition')
    expect(f.executor.quiescing(f.key)).toBeNull()
  } finally {
    await f.close()
  }
})

test('a different selection releases its predecessor before quiescing', async () => {
  const f = await fixture()
  try {
    await expect(f.run(f.refuse)).rejects.toBeInstanceOf(EvictionRefused)
    await expect(
      f.run(async (execution) => {
        f.select(execution, { ...f.report, transition: 'successor' })
        execution.submit?.close?.()
        return 'committed'
      }),
    ).resolves.toBe('committed')
    expect(f.executor.quiescing(f.key)).toBeNull()
  } finally {
    await f.close()
  }
})

test('coordinator abandonment releases a retained transition without another selection', async () => {
  const f = await fixture()
  try {
    await expect(f.run(f.refuse)).rejects.toBeInstanceOf(EvictionRefused)
    f.lifecycle.captureAbandon(f.report)()
    expect(f.executor.quiescing(f.key)).toBeNull()
    expect(f.tokens.size).toBe(0)
  } finally {
    await f.close()
  }
})

test('an abandoned preparation cannot resume into submission', async () => {
  const f = await fixture()
  const submitted = vi.fn()
  vi.mocked(f.lifecycle.prepare).mockImplementationOnce(async () => {
    f.lifecycle.captureAbandon(f.report)()
    expect(f.tokens.size, 'abandon settles the in-flight admission').toBe(0)
    return { remaining: 0 }
  })
  try {
    await expect(
      f.run(async (execution) => {
        f.select(execution)
        submitted()
        execution.submit?.close?.()
        return 'committed'
      }),
    ).rejects.toThrow('Removal selection superseded')
    expect(submitted).not.toHaveBeenCalled()
    expect(f.executor.quiescing(f.key)).toBeNull()
  } finally {
    await f.close()
  }
})

test('abandonment cannot release a submitted lease before settlement', async () => {
  const f = await fixture()
  try {
    await expect(
      f.run(async (execution) => {
        f.select(execution)
        execution.submit?.close?.()
        f.lifecycle.captureAbandon(f.report)()
        expect(
          f.executor.quiescing(f.key),
          'submitted lease survives until settlement',
        ).not.toBeNull()
        return 'committed'
      }),
    ).resolves.toBe('committed')
    expect(f.executor.quiescing(f.key)).toBeNull()
  } finally {
    await f.close()
  }
})

test('an abandoned quiesce releases its late lease without starting preparation', async () => {
  const f = await fixture()
  const entered = defer<void>()
  const release = defer<void>()
  const acquire = f.executor.quiesce.bind(f.executor)
  vi.spyOn(f.executor, 'quiesce').mockImplementationOnce(async (...args) => {
    const lease = await acquire(...args)
    entered.resolve()
    await release.promise
    return lease
  })
  const submitted = vi.fn()
  let work: Promise<unknown> | undefined
  try {
    work = f
      .run(async (execution) => {
        f.select(execution)
        submitted()
        return 'committed'
      })
      .catch((error: unknown) => error)
    await entered.promise
    f.lifecycle.captureAbandon(f.report)()
    expect(f.tokens.size).toBe(0)
    release.resolve()
    expect(await work).toMatchObject({ message: 'Removal selection superseded' })
    expect(
      f.lifecycle.prepare,
      'abandoned acquisition cannot start preparation',
    ).not.toHaveBeenCalled()
    expect(submitted).not.toHaveBeenCalled()
    expect(f.executor.quiescing(f.key)).toBeNull()
  } finally {
    release.resolve()
    await work
    vi.restoreAllMocks()
    await f.close()
  }
})

test('captured removal cleanup cannot release resources installed after capture', async () => {
  const f = await fixture()
  try {
    await expect(f.run(f.refuse)).rejects.toBeInstanceOf(EvictionRefused)
    const cancel = f.lifecycle.captureAbandon(f.report)
    f.lifecycle.captureAbandon(f.report)()
    await expect(f.run(f.refuse)).rejects.toBeInstanceOf(EvictionRefused)
    const lease = f.executor.quiescing(f.key)
    expect(lease).not.toBeNull()
    cancel()
    expect(f.executor.quiescing(f.key)).toEqual(lease)
    f.lifecycle.captureAbandon(f.report)()
    expect(f.executor.quiescing(f.key)).toBeNull()
  } finally {
    await f.close()
  }
})

test.each(['groupID', 'incarnation', 'lifecycleGeneration'] as const)(
  'removal capture ignores a report with a foreign %s',
  async (field) => {
    const f = await fixture()
    try {
      await expect(f.run(f.refuse)).rejects.toBeInstanceOf(EvictionRefused)
      const foreign = {
        ...f.report,
        key: {
          ...f.key,
          ...(field === 'groupID' ? { groupID: 'other-group' } : {}),
          ...(field === 'incarnation' ? { incarnation: 2 } : {}),
        },
        ...(field === 'lifecycleGeneration' ? { lifecycleGeneration: 1 } : {}),
      }
      f.lifecycle.captureAbandon(foreign)()
      expect(f.executor.quiescing(f.key)).not.toBeNull()
      f.lifecycle.captureAbandon(f.report)()
      expect(f.executor.quiescing(f.key)).toBeNull()
    } finally {
      await f.close()
    }
  },
)

test('captured cancellation releases resources acquired later by its operation', async () => {
  const f = await fixture()
  const entered = defer<void>()
  const resume = defer<void>()
  const acquire = f.executor.quiesce.bind(f.executor)
  vi.spyOn(f.executor, 'quiesce').mockImplementation(async (...args) => {
    entered.resolve()
    await resume.promise
    return acquire(...args)
  })
  const failed = f.run(f.refuse).catch((error: unknown) => error)
  try {
    await entered.promise
    const cancel = f.lifecycle.captureAbandon(f.report)
    resume.resolve()
    expect(await failed).toBeInstanceOf(EvictionRefused)
    expect(f.executor.quiescing(f.key)).not.toBeNull()
    cancel()
    expect(f.executor.quiescing(f.key)).toBeNull()
    expect(f.tokens.size).toBe(0)
    const admit = vi.spyOn(f.admission, 'admit')
    await expect(f.run(f.refuse)).rejects.toBeInstanceOf(EvictionRefused)
    expect(admit, 'later admission cannot reuse the retired cached token').toHaveBeenCalledTimes(1)
  } finally {
    resume.resolve()
    await failed
    vi.restoreAllMocks()
    await f.close()
  }
})

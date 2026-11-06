import type { GroupOptions } from '@kumiai/mls'

import { entryCapability } from '../../src/entry-capability.js'
import { registrySourceExecutor } from '../../src/registry/source-executor.js'
import { manageRecoveryCandidate } from './managed-recovery.js'
import { createGatedRegistryFixture } from './registry.js'

export async function sourceReplayFixture(options: GroupOptions = {}, welcomeSource = false) {
  const f = await createGatedRegistryFixture({
    mode: 'real-mls',
    setup: welcomeSource ? 'empty' : 'seeded',
    groupID: 'replay',
    options,
  })
  const welcome = welcomeSource ? await f.welcomeHistory('last-resort') : null
  if (welcome !== null) await f.registry.seed(welcome.exact, { packageUse: welcome.packageUse })
  const key = { groupID: 'replay', incarnation: 1 }
  const recovery = await f.confirmedRecovery(key, { confirm: true, format: 'captured' })
  if (!('format' in recovery.record)) throw new Error('Expected captured record')
  const registered = entryCapability(f.device.groups)
  if (registered === null) throw new Error('Missing entry')
  const entry = registered
  const record = recovery.record
  const params = {
    source: recovery.source,
    rejoinID: record.id,
    proof: recovery.proof,
    write: {
      mutationID: record.switchMutationID as string,
      source: { rejoinID: record.id },
      destination: {
        control: { cursor: { position: recovery.proof.position, epoch: record.epochAfter } },
      },
    },
  }
  async function remove(onPrepare?: () => void) {
    const mutationID = crypto.randomUUID()
    await entry.run(
      { groupID: key.groupID, mutationID },
      async (reads, closing) => {
        onPrepare?.()
        const state = await reads.state(1)
        if (state === null || state.deleted) throw new Error('Missing state')
        const terminal = { ...state, version: state.version + 1, terminal: true }
        return closing.freeze({
          source: key,
          reason: 'terminal',
          prepared: { expected: await reads.lifetime(), value: terminal },
          domain: { states: [terminal], lifetime: null },
        })
      },
      async (stores, terminal) => {
        await stores.incarnation(1).state.save(terminal)
        await stores.incarnation(1).control.apply({ deleteRejoin: true }, mutationID)
      },
    )
  }
  const source = registrySourceExecutor(f.registry)
  const binding = await source.control.admit(key, 'recovery')
  const replay = () =>
    source.executor.execute({
      binding,
      command: 'recovery.replay',
      input: { key, recordID: record.id },
    })
  const managed = () => manageRecoveryCandidate(f.registry, recovery.candidate, params)
  const switchCandidate = (candidate: Awaited<ReturnType<typeof managed>>) =>
    f.registry.switchIncarnation(candidate, params)
  return {
    f,
    welcome,
    key,
    recovery,
    record,
    params,
    remove,
    source,
    binding,
    replay,
    managed,
    switchCandidate,
    entry,
  }
}

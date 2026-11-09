import type { OwnIdentity } from '@kokuin/token'
import { encodeClientState, type GroupHandle, type GroupOptions } from '@kumiai/mls'

import { controlBuildContexts } from '../../src/control-write-context.js'
import { entryCapability } from '../../src/entry-capability.js'
import type { RecoveryBinding } from '../../src/recovery.js'
import { registrySourceExecutor } from '../../src/registry/source-executor.js'
import { recoveryTrustFor } from '../../src/registry/trust.js'
import { manageRecoveryCandidate } from './managed-recovery.js'
import { createAsyncLocalOwnershipContext } from './ownership-context.js'
import { createGatedRegistryFixture, registryFixtureCapturedRecovery } from './registry.js'
import { registryHandle } from './registry-welcome.js'

export const sourceReplayModes = [
  { mode: 'real-mls', context: 'absent' },
  { mode: 'real-mls', context: 'supplied' },
  { mode: 'double', context: 'absent' },
  { mode: 'double', context: 'supplied' },
] as const
export type SourceReplayMode = (typeof sourceReplayModes)[number]

export async function sourceReplayFixture(
  configuration: {
    mode?: SourceReplayMode['mode']
    context?: SourceReplayMode['context']
    options?: GroupOptions
    identity?: OwnIdentity
    recoveryBinding?: RecoveryBinding
    source?: GroupHandle
    responder?: { identity: OwnIdentity; group: GroupHandle }
    welcomeSource?: boolean
  } = {},
) {
  const { options = {}, welcomeSource = false } = configuration
  const f = await createGatedRegistryFixture({
    mode: configuration.mode ?? 'real-mls',
    ownershipContext:
      configuration.context === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
    identity: configuration.identity,
    setup: welcomeSource || configuration.source ? 'empty' : 'seeded',
    groupID: 'replay',
    options,
  })
  f.environment.recoveryBinding = configuration.recoveryBinding
  const welcome = welcomeSource ? await f.welcomeHistory('last-resort') : null
  if (welcome !== null)
    await f.registry.seed(welcome.exact, { packageUse: welcome.packageUses.exact })
  const key = { groupID: 'replay', incarnation: 1 }
  if (configuration.source !== undefined) {
    const group = await registryHandle({
      mode: configuration.mode ?? 'real-mls',
      handle: configuration.source,
      options: f.environment.options,
    })
    await f.installRows({
      key,
      state: {
        ...key,
        version: 1,
        deleted: false,
        terminal: false,
        epoch: Number(group.epoch),
        epochAuthenticator: group.state.keySchedule.epochAuthenticator,
        state: encodeClientState(group.state),
        credential: group.credential,
        ledger: group.ledgerTokens,
        senderHWM: 0,
      },
      trust: recoveryTrustFor(group, key, null),
    })
  }
  const recovery =
    configuration.responder === undefined
      ? await f.confirmedRecovery(key, { confirm: true, format: 'captured' })
      : await registryFixtureCapturedRecovery(f, key, {
          confirm: true,
          responder: configuration.responder,
        })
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
        const control = stores.incarnation(1).control
        const snapshot = await control.load()
        controlBuildContexts.set(stores.tx, { kind: 'retirement', key })
        try {
          await control.apply(
            {
              deleteRejoin: true,
              commitOnce: null,
              deleteOperations: snapshot.operations.map(({ id }) => id),
            },
            mutationID,
          )
        } finally {
          controlBuildContexts.delete(stores.tx)
        }
        await stores.incarnation(1).state.save(terminal)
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

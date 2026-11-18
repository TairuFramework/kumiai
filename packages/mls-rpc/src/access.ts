import {
  assertRetainsKnownEffects,
  type GroupHandle,
  type HoldingToken,
  restrictCommitAuthoring,
} from '@kumiai/mls'
import {
  type AdmissionContext,
  type AdoptionExpected,
  type AdoptionWrite,
  type AdoptionWriteFactory,
  type CheckpointRecord,
  type ControlSnapshot,
  type ControlStore,
  ControlWriteNotCommittedError,
  type DurableClock,
  digestAppliedCommit,
  durableClockOf,
  type EvictionInstallResult,
  EvictionRefused,
  type GroupKey,
  type PendingAppFrame,
  type PublicControlSnapshot,
  type RosterEntry,
  type SendAdmission,
  type SubmitHook,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { defaultKeyRetentionConfig } from 'ts-mls'

import { ownCommitTransition } from './control-journal.js'
import { propagateDurableClock } from './durable-clock.js'
import { bindEvictionFencing, requireEvictionFencing } from './eviction-fencing.js'
import { admitHandleEviction, handleEvicts, settleEvictionSubmission } from './eviction-report.js'
import { DisplacedGroupHandleError, SubmissionFenceError } from './persistence-errors.js'
import { admissionAccess } from './registry/admission-configuration.js'
import { trackEvictionAdmission } from './submission-tracker.js'
import { runSubmitHooks } from './submit-hooks.js'

export type PersistContext = {
  holding?: HoldingToken
  submit?: SubmitHook
  appDrainTransition?: string
}

type PersistOpened = (stagedState: Uint8Array, record: PendingAppFrame) => Promise<void>

export type ControlRead = { handle: GroupHandle; source: AdoptionExpected }
export type UnmanagedControlReadScope = ControlRead & {
  refresh(): Promise<ControlRead>
  loadControl(control?: ControlStore): Promise<ControlSnapshot>
  loadCheckpoints?(): Promise<Array<CheckpointRecord>>
}

export type UnmanagedControlHandleAccess = Pick<
  UnmanagedHandleAccess,
  'keyRetention' | 'epoch' | 'admission' | 'read' | 'readControl' | 'mutate' | 'replace'
>

type UnmanagedHandleAccessOpenParams<TValue> = {
  fn: (handle: GroupHandle, persistOpened: PersistOpened) => Promise<TValue>
  persistOpened: PersistOpened
}

export type UnmanagedHandleAccess = {
  readonly keyRetention: number
  readControl<TValue>(fn: (scope: UnmanagedControlReadScope) => Promise<TValue>): Promise<TValue>
  /** Published with admission after mutation/open and after replacement adoption resolves. */
  epoch(): number
  /** Lock-free snapshot. During adoption it describes the epoch being left. */
  admission(): SendAdmission
  read<TValue>(fn: (handle: GroupHandle) => TValue | Promise<TValue>): Promise<TValue>
  mutate<TValue>(
    fn: (
      handle: GroupHandle,
      persist: (handle: GroupHandle, ctx?: PersistContext) => Promise<void>,
    ) => Promise<TValue>,
    adoption?: AdoptionWriteFactory,
  ): Promise<TValue>
  /** Run prepare and retain known lifecycle effects under the persistence gate. */
  replace(
    next: GroupHandle,
    adoption?: AdoptionWriteFactory,
    prepare?: (current: GroupHandle, source: AdoptionExpected) => Promise<boolean>,
    admission?: AdmissionContext,
  ): Promise<void>
  open<TValue>(params: UnmanagedHandleAccessOpenParams<TValue>): Promise<TValue>
}

/** Refuses a replacement that drops lifecycle effects the live handle knows. */
export function retainsKnownEffects(next: GroupHandle): (live: GroupHandle) => Promise<void> {
  return async (live) => {
    const controller = live.anchor.controller
    if (controller != null)
      await assertRetainsKnownEffects({
        controller,
        known: live.registry,
        candidate: next.registry,
        crypto: live.crypto,
      })
  }
}

/** Run the effect guard inside the existing replacement gate. */
export type GuardedReplaceParams = {
  access: UnmanagedControlHandleAccess
  next: GroupHandle
  adoption?: AdoptionWriteFactory
  admission?: AdmissionContext
}
export async function guardedReplace({
  access,
  next,
  adoption,
  admission,
}: GuardedReplaceParams): Promise<EvictionInstallResult> {
  requireEvictionFencing(access, 'replace')
  const guard = retainsKnownEffects(next)
  let ran = false
  let evicts = false
  const tracker = trackEvictionAdmission(admission)
  try {
    await access.replace(
      next,
      adoption,
      async (live) => {
        evicts = handleEvicts(live, next, 'replacement')
        await guard(live)
        ran = true
        return true
      },
      admissionAccess(access).mode === 'portable-obligated' ? tracker.admission : admission,
    )
    if (ran && evicts && admissionAccess(access).mode === 'portable-obligated')
      tracker.assertComplete()
  } catch (error) {
    if (error instanceof EvictionRefused)
      return {
        applied: false,
        advanced: false,
        prerequisite: { kind: 'app-drain', report: error.report },
      }
    throw error
  } finally {
    tracker.settle()
  }
  if (!ran) throw new Error('UnmanagedHandleAccess.replace did not run its guard')
}

export type SimpleHandleAccessParams = {
  key: GroupKey
  stateVersion: () => number | Promise<number>
  handle: () => GroupHandle
  adopt: (next: GroupHandle) => void | Promise<void>
  /**
   * With submission hooks, call fence synchronously immediately before the atomic write,
   * with no intervening group commit. Calls after persist settles are refused.
   * Two-phase roots register submit instead. fence runs validation and closure together;
   * hosts using it must finish every other root validation first.
   */
  persist?: (
    handle: GroupHandle,
    write: AdoptionWrite | undefined,
    context: { fence: () => void; submit: SubmitHook; appDrainTransition?: string },
  ) => void | Promise<void>
}

export function simpleHandleAccess(params: SimpleHandleAccessParams): UnmanagedHandleAccess {
  const key = { ...params.key }
  const initial = params.handle()
  const keyRetention =
    initial.context.clientConfig?.keyRetentionConfig.retainKeysForEpochs ??
    defaultKeyRetentionConfig.retainKeysForEpochs
  let publishedAdmission = initial.sendAdmission()
  let tail: Promise<void> = Promise.resolve()
  const serialise = async <TValue>(fn: () => Promise<TValue>): Promise<TValue> => {
    const previous = tail
    const { promise, resolve: release } = defer<void>()
    tail = promise
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }
  const readControl = async (): Promise<ControlRead> => {
    const handle = restrictCommitAuthoring(params.handle())
    return {
      handle,
      source: {
        key: { ...key },
        stateVersion: await params.stateVersion(),
        identity: {
          ...key,
          epoch: Number(handle.epoch),
          authenticator: handle.state.keySchedule.epochAuthenticator.slice(),
        },
      },
    }
  }
  const save = async (
    handle: GroupHandle,
    adoption?: AdoptionWriteFactory,
    current?: GroupHandle,
    context?: PersistContext,
    admission?: AdmissionContext,
  ): Promise<void> => {
    const write = adoption?.({
      incarnation: key.incarnation,
      epochAfter: Number(handle.epoch),
      removed: !handle
        .listMembers()
        .some((member) => member.leafIndex === handle.state.privatePath.leafIndex),
      epochAuthenticator: handle.state.keySchedule.epochAuthenticator.slice(),
    })
    const own = write?.expected?.journal !== undefined && write.expected.occurrence !== undefined
    if (current !== undefined && own) await current.carryReceiveProgress(handle)
    let submit = context?.submit
    if (current !== undefined) {
      submit = admitHandleEviction({
        access,
        key,
        before: current,
        candidate: handle,
        admission,
        transition: own
          ? ownCommitTransition(write)
          : digestAppliedCommit(handle.state.keySchedule.epochAuthenticator),
        path: own ? 'own' : 'replacement',
        removal: handle.state.groupActiveState.kind === 'removedFromGroup',
      })
    }
    const clock = Reflect.get(access, durableClockOf) as DurableClock | undefined
    let committed = false
    let fenced = false
    let settled = false
    let refusal: { error: unknown } | undefined
    let validated = false
    const submission: SubmitHook = {
      validate(context) {
        if (settled) throw new SubmissionFenceError('Persist has already settled')
        if (validated) {
          if (refusal !== undefined) throw refusal.error
          return
        }
        validated = true
        try {
          submit?.validate?.(context)
        } catch (error) {
          refusal = { error }
          throw error
        }
      },
      close() {
        if (settled || !validated || refusal !== undefined || fenced) return
        fenced = true
        submit?.close?.()
      },
    }
    const fence = () => {
      if (settled) throw new SubmissionFenceError('Persist has already settled')
      runSubmitHooks([submission], {
        startVersion(groupID) {
          if (groupID !== key.groupID || clock === undefined)
            throw new TypeError('Submission requires the group durable clock')
          return clock.current()
        },
      })
    }
    if (params.persist === undefined) {
      try {
        fence()
      } finally {
        if (submit !== undefined) settleEvictionSubmission(submit)
      }
    } else {
      try {
        await params.persist(handle, write, {
          fence,
          submit: submission,
          appDrainTransition:
            context?.appDrainTransition ??
            (current === undefined
              ? undefined
              : own
                ? ownCommitTransition(write)
                : digestAppliedCommit(handle.state.keySchedule.epochAuthenticator)),
        })
        committed = true
      } finally {
        settled = true
        if (submit !== undefined)
          settleEvictionSubmission(submit, committed ? 'committed' : 'rolled-back')
      }
      if (refusal !== undefined)
        throw new SubmissionFenceError('Persist resolved after its submission fence refused', {
          cause: refusal.error,
        })
      if (submit !== undefined && !fenced)
        throw new SubmissionFenceError('Persist resolved without calling its submission fence')
    }
  }

  const access: UnmanagedHandleAccess = {
    keyRetention,
    epoch: () => publishedAdmission.epoch,
    admission: () => publishedAdmission,
    readControl: (fn) =>
      serialise(async () => {
        let active = true
        const refresh = async (): Promise<ControlRead> => {
          if (!active) throw new Error('Control read scope has ended')
          const value = await readControl()
          if (!active) throw new Error('Control read scope has ended')
          return value
        }
        const loadControl = async (control?: ControlStore): Promise<ControlSnapshot> => {
          if (!active) throw new Error('Control read scope has ended')
          if (control === undefined) throw new TypeError('A control store is required')
          if (control.key.groupID !== key.groupID || control.key.incarnation !== key.incarnation)
            throw new DisplacedGroupHandleError('Control store belongs to another incarnation')
          const value = await control.load()
          if (!active) throw new Error('Control read scope has ended')
          return value
        }
        try {
          return await fn({ ...(await readControl()), refresh, loadControl })
        } finally {
          active = false
        }
      }),
    read: (fn) => serialise(async () => await fn(restrictCommitAuthoring(params.handle()))),
    mutate: (fn, adoption) =>
      serialise(async () => {
        if (adoption != null && params.persist == null) {
          throw new ControlWriteNotCommittedError('adoption requires a persist callback')
        }
        const handle = restrictCommitAuthoring(params.handle())
        let saved = false
        const persist = async (current: GroupHandle, ctx?: PersistContext): Promise<void> => {
          await save(current, adoption, undefined, ctx)
          saved = true
        }
        const result = await fn(handle, persist)
        if (!saved) await save(handle, adoption)
        publishedAdmission = handle.sendAdmission()
        return result
      }),
    replace: (next, adoption, prepare, admission) =>
      serialise(async () => {
        const retention =
          next.context.clientConfig?.keyRetentionConfig.retainKeysForEpochs ??
          defaultKeyRetentionConfig.retainKeysForEpochs
        if (retention !== keyRetention) throw new TypeError('Replacement key retention differs')
        restrictCommitAuthoring(next)
        const current = await readControl()
        if (prepare != null && !(await prepare(current.handle, current.source))) return
        if (adoption != null && params.persist == null) {
          throw new ControlWriteNotCommittedError('adoption requires a persist callback')
        }
        await retainsKnownEffects(next)(current.handle)
        await save(next, adoption, current.handle, undefined, admission)
        await params.adopt(next)
        publishedAdmission = next.sendAdmission()
        next.confirmAdopted()
      }),
    open: ({ fn, persistOpened }) =>
      serialise(async () => {
        const handle = restrictCommitAuthoring(params.handle())
        const result = await fn(handle, persistOpened)
        publishedAdmission = handle.sendAdmission()
        return result
      }),
  }
  return bindEvictionFencing(propagateDurableClock(access, [params.persist, params.adopt]))
}

export type GroupReadSnapshot = {
  source: AdoptionExpected
  epoch: number
  roster: Array<RosterEntry>
  ledger: Array<string>
  ledgerComplete: boolean
}

export type HandleAccess = {
  readonly keyRetention: number
  epoch(): number
  admission(): SendAdmission
  read(): Promise<GroupReadSnapshot>
  readControl(): Promise<{ snapshot: GroupReadSnapshot; control: PublicControlSnapshot }>
}

import type { ProtocolDefinition } from '@enkaku/protocol'
import type { ChainNodeStatus } from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { toB64U } from '@sozai/codec'
import type { Runtime, Scheduler } from '@sozai/runtime'

import { createAdoptionCoordinator } from './adoption.js'
import { CONTROLLER_KEY_ALGORITHM } from './adoption-types.js'
import type { AnchorSlotQueue } from './anchor-slot.js'
import { createAnchoredCommitLane } from './anchored-commit.js'
import { decodeAnchoredFrame } from './anchored-frame.js'
import { createAnchoredLifecycle, createLifecycleErrorSink } from './anchored-lifecycle.js'
import { createAnchoredRecoveryFlow } from './anchored-recovery-flow.js'
import { createAnchoredCommitWalker } from './anchored-walk.js'
import type { AppLane } from './app-lane.js'
import { type AppliedCommit, digestAppliedCommit } from './classify.js'
import { asLogPosition } from './cursor.js'
import { HubActivationError } from './errors.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from './handshake.js'
import { notifyHost } from './host-notice.js'
import { createRegistrationCoordinator, type HubGroupIdentity } from './hub-activation.js'
import type { HubMux } from './hub-mux.js'
import { createHubProofManager } from './hub-proof.js'
import { createCommitEntryResolvers } from './ledger-entries.js'
import { createInstalledNodeWatcher } from './node-status.js'
import type { AnchorRotation } from './peer-anchor-rotation.js'
import type { AppDelivery } from './peer-app-delivery.js'
import { type CommitLane, lostCommitOf } from './peer-commit-lane.js'
import type { PeerLane } from './peer-lane.js'
import type { OwedIntent } from './peer-owed-intent.js'
import type { PeerPass } from './peer-pass.js'
import type { Recovery } from './peer-recovery.js'
import type { RecoveryRecord } from './peer-recovery-record.js'
import type { PeerRendezvous } from './peer-rendezvous.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerMLSParams, GroupPeerParams } from './peer-types.js'
import { encodeRecoveryConfirmRequest } from './recovery.js'
import { waitForRecoveryConfirmation } from './recovery-confirmation.js'
import type { RecoveryJournal } from './recovery-journal.js'
import { mergeOwedIntent } from './recovery-journal.js'
import { decodeOwedIntent } from './recovery-record.js'
import { inboxTopic, protocolTopic } from './topic.js'
import { createTopicBindings } from './topic-bindings.js'

export type AnchoredHost = Pick<
  GroupPeerParams<Record<string, ProtocolDefinition>>,
  'crypto' | 'protocols' | 'appCursorStore'
> &
  (
    | Pick<
        GroupPeerMLSParams,
        | 'mls'
        | 'recoveryJournal'
        | 'adoptionObligations'
        | 'appOutbox'
        | 'registrationStore'
        | 'controllerSigner'
        | 'onSecurityNotice'
        | 'onError'
        | 'onActivated'
      >
    | {
        mls?: undefined
        recoveryJournal?: undefined
        adoptionObligations?: undefined
        appOutbox?: undefined
        registrationStore?: undefined
        controllerSigner?: undefined
        onSecurityNotice?: undefined
        onError?: undefined
        onActivated?: undefined
      }
  )

export type AnchoredParams = {
  state: PeerState
  host: AnchoredHost
  hub: LogHub
  mux: HubMux
  lane: PeerLane
  slots: AnchorSlotQueue | undefined
  owed: OwedIntent
  handshakes: PeerRendezvous
  anchorRotation: AnchorRotation
  commitLane: CommitLane
  recoveryRecord: RecoveryRecord
  recovery: Recovery
  appDelivery: AppDelivery
  pass: PeerPass
  appLane: AppLane
  appliedByEpoch: Map<number, AppliedCommit & { confirmationEpoch?: number }>
  abort: AbortController
  platformRuntime: Runtime
  scheduler: Scheduler
  logSource: string
  localDID: string
  monotonicNow: () => number
  recoveryTimeoutMs: number
  recoveryDeadlineMs: number
  installedStatus: () => Promise<ChainNodeStatus>
  installControlListeners: (topics: { commitTopicID: string; rendezvousTopicID: string }) => void
  settleStart: () => Promise<void>
  replayJournal: () => Promise<boolean>
  rebuildEpoch: () => Promise<void>
}

export type Anchored = {
  composeAnchored: (group: HubGroupIdentity) => Promise<void>
}

export function createAnchored(params: AnchoredParams): Anchored {
  const {
    state,
    host,
    hub,
    mux,
    lane,
    slots,
    owed,
    handshakes,
    anchorRotation,
    commitLane,
    recoveryRecord,
    recovery,
    appDelivery,
    pass,
    appLane,
    appliedByEpoch,
    abort,
    platformRuntime,
    scheduler,
    logSource,
    localDID,
    monotonicNow,
    recoveryTimeoutMs,
    recoveryDeadlineMs,
    installedStatus,
    installControlListeners,
    settleStart,
    replayJournal,
    rebuildEpoch,
  } = params
  const { crypto, mls, recoveryJournal, appCursorStore, protocols } = host

  const composeAnchored = async (group: HubGroupIdentity): Promise<void> => {
    if (
      mls == null ||
      commitLane.journal == null ||
      slots == null ||
      host.adoptionObligations == null ||
      host.appOutbox == null ||
      recoveryJournal == null
    )
      throw new HubActivationError({
        phase: 'configuration',
        cause: 'Anchored peers require durable MLS stores and adoption obligations',
      })
    const port = mls
    const commitJournal = commitLane.journal
    const slotQueue = slots
    const obligations = host.adoptionObligations
    const onError = createLifecycleErrorSink(host.onError)
    const recoveryRecords: RecoveryJournal = {
      get: () => recoveryJournal.get(),
      put: (record) => recoveryJournal.put(record),
      markPublished: (record) => recoveryJournal.markPublished(record),
      markAbandoned: (record) => recoveryJournal.markAbandoned(record),
      clear: (publishID) => recoveryJournal.clear(publishID),
      abandoned: () => recoveryJournal.abandoned(),
      forgetAbandonedBefore: (record) => recoveryJournal.forgetAbandonedBefore(record),
      getIntent: () => owed.readIntentBytes(),
      putIntent: (bytes) =>
        owed.updateIntent(recoveryJournal, (current) => ({
          ...decodeOwedIntent(bytes),
          owed: current?.owed ?? [],
        })),
      clearIntent: () => owed.updateIntent(recoveryJournal, () => null),
    }
    state.commitTopicID = group.commitTopicID
    state.rendezvousTopicID = group.rendezvousTopicID
    const manager = createHubProofManager({
      identity: group,
      crypto,
      hub,
      slots: slotQueue,
      localDID,
      now: platformRuntime.now,
      signal: abort.signal,
      exportRecoverySecret: async () => port.exportRecoverySecret(),
      onRefused: (error) => state.lifecycle?.proofRefused(error),
    })
    state.proofs = manager
    const admission = createRegistrationCoordinator({
      identity: group,
      mls: port,
      crypto,
      chain: () => hub.chain,
      store: host.registrationStore,
      signal: abort.signal,
    })
    const topicBindings = createTopicBindings({
      source: logSource,
      identity: group,
      hub,
      proofs: manager,
      localDID,
      installedStatus,
      onRefusal: () => state.watcher?.trigger(),
      loadTrustedCursor: async (key) => (await appCursorStore?.load(key)) ?? null,
      signal: abort.signal,
    })
    topicBindings.events.on('rollbackSuspected', (position) => {
      notifyHost(host.onSecurityNotice, {
        groupID: group.commitTopicID,
        kind: 'rollbackSuspected',
        ...position,
      })
    })
    state.bindings = topicBindings
    const prepare = async () => {
      await topicBindings.prepare({ tag: group.commitTag, historical: true })
      await topicBindings.prepare({ tag: group.rendezvousTag, historical: true })
      const status = await installedStatus()
      if (status.state !== 'live') return
      for (const name of Object.keys(protocols))
        await topicBindings.prepare({
          tag: protocolTopic({
            secret: state.anchor.secret,
            epoch: state.anchor.epoch,
            protocol: name,
          }),
          historical: false,
        })
      await topicBindings.prepare({
        tag: inboxTopic({
          secret: state.anchor.secret,
          epoch: state.anchor.epoch,
          memberDID: localDID,
        }),
        historical: false,
      })
    }
    let thrownAdvance: string | undefined
    const releaseThrownAdvance = async () => {
      if (thrownAdvance == null) return
      await anchorRotation.releaseUnlanded({ port, advance: thrownAdvance })
      thrownAdvance = undefined
    }
    const incoming = createAnchoredCommitWalker({
      source: logSource,
      localDID,
      identity: group,
      mux,
      mls: port,
      outbox: host.appOutbox,
      proofs: manager,
      bindings: topicBindings,
      watcher: {
        replace: (position) => state.watcher?.replace(position),
        trigger: () => state.watcher?.trigger(),
        check: installedStatus,
        dispose: () => state.watcher?.dispose(),
        drained: async () => {
          await state.watcher?.drained()
        },
      },
      drain: () => appLane.deliver(),
      findUndecodable: (message) => decodeAnchoredFrame(message.payload).undecodable,
      apply: async (message) => {
        const frame = decodeAnchoredFrame(message.payload)
        if (frame.undecodable != null) throw frame.undecodable
        const commitFrame = frame.commit
        const position = asLogPosition(message.sequenceID)
        const digest = digestAppliedCommit(commitFrame.commit)
        const header = await port.readCommitHeader(commitFrame.commit)
        const epochBefore = await port.readEpoch()
        const resolvers = createCommitEntryResolvers({
          sealedEntries: commitFrame.sealedEntries,
          openEntries: crypto.openEntries,
        })
        await releaseThrownAdvance()
        const refused = await commitLane.acceptRefused({
          commit: commitFrame.commit,
          sequenceID: position,
          transition: message.transition,
        })
        const advancing = anchorRotation.advanceHandle({
          port,
          identity: {
            epochAfter: (header?.epoch ?? epochBefore) + 1,
            forced: header?.external === true,
            advance: digest,
          },
          floorPosition: position,
          ratchet: async () => {
            if (refused != null) return refused.install()
            const applied = await port.processCommit({
              commit: commitFrame.commit,
              ...(message.transition == null
                ? {}
                : { transition: { ...message.transition, topicID: message.topicID } }),
              context: { senderDID: message.senderDID, ...resolvers },
            })
            if (header?.external) {
              if (applied.advanced)
                handshakes.recordCommitOutcome(position, {
                  kind: 'applied',
                  commitDigest: digest,
                  ...(await port.confirmationKey({ position, commitDigest: digest })),
                })
              else
                handshakes.recordCommitOutcome(position, {
                  kind: 'refused',
                  commitDigest: digest,
                  reason: applied.refusal ?? 'invalid',
                })
            }
            return applied
          },
        })
        let result: Awaited<typeof advancing>
        try {
          result = await advancing
        } catch (error) {
          thrownAdvance = digest
          try {
            await releaseThrownAdvance()
          } catch {}
          throw error
        }
        if (result.advanced) appliedByEpoch.set(epochBefore, { sequenceID: position, digest })
        await refused?.settle()
        return result
      },
      afterAdvance: prepare,
      onWalked: ({ unsettled }) => {
        if (unsettled) pass.owe()
      },
      onStranded: () => {
        state.healRequested = true
        lane.post(() => void recovery.healIfRequested())
      },
      onError: (error) => notifyHost(onError, { error, trigger: 'adoptedRotation' }),
      signal: abort.signal,
    })
    state.walker = incoming
    state.refreshCommitReplay = async () => {
      await manager.proveInstalled()
    }
    const listenForControl = () => {
      if (state.commitUnsubscribe == null)
        installControlListeners({
          commitTopicID: group.commitTopicID,
          rendezvousTopicID: group.rendezvousTopicID,
        })
    }
    const activateRuntime = async () => {
      listenForControl()
      await appDelivery.restorePending()
      await rebuildEpoch()
    }
    let appPullOwed = true
    const pullOwedApp = () => {
      if (!appPullOwed) return
      appPullOwed = false
      if (crypto.pending != null) {
        pass.request()
        return
      }
      void lane
        .runSerial(async () => {
          if (!state.disposed) await appLane.deliver()
        })
        .catch(() => {
          if (state.disposed) return
          if (active.isPublishing()) pass.request()
          else appPullOwed = true
        })
    }
    const active = createAnchoredLifecycle({
      identity: group,
      hub,
      registration: {
        drained: admission.drained,
        verify: async () => {
          const result = await admission.verify()
          await hub.subscribe({
            subscriberDID: localDID,
            topicID: group.rendezvousTopicID,
            requireBound: group.chainID,
          })
          if (state.rendezvousUnsubscribe == null)
            state.rendezvousUnsubscribe = mux.onInbound({
              topicID: group.rendezvousTopicID,
              listener: handshakes.onRendezvousMessage,
              options: { requireBound: group.chainID },
            })
          return result
        },
      },
      proofs: manager,
      slots: slotQueue,
      coordinator: () => {
        const next = createAdoptionCoordinator({
          groupID: group.commitTopicID,
          genesisKey: { alg: CONTROLLER_KEY_ALGORITHM, bytes: group.anchor.genesisKey },
          obligations,
          journal: commitJournal,
          mls: port,
          chain: () => hub.chain,
          runInLane: lane.runSerial,
          replayJournal: async () => {
            await replayJournal()
          },
          catchUp: async () => {
            await incoming.walk()
            return incoming.isStranded() ? 'stranded' : 'complete'
          },
          readProved: async () => (await slotQueue.load())?.proved ?? null,
          signer: host.controllerSigner,
          onSecurityNotice: host.onSecurityNotice,
          onError: (failure) => notifyHost(onError, failure),
          signal: abort.signal,
        })
        state.coordinator = next
        return next
      },
      watcher: () => {
        const next = createInstalledNodeWatcher({
          scheduler,
          identity: group,
          chain: () => hub.chain,
          onStatus: (status) => {
            if (status.state === 'superseded') state.lifecycle?.catchUp(status)
            if (status.state === 'dead')
              void state.lifecycle?.checkInBackground({ trigger: 'adoptedRotation' })
          },
          signal: abort.signal,
        })
        next.events.on('checkFailed', ({ error }) => {
          notifyHost(onError, { error, trigger: 'timer' })
        })
        state.watcher = next
        return next
      },
      runInLane: lane.runSerial,
      settleStart,
      onRetryOwned: pass.hold,
      replayJournal: async () => {
        await replayJournal()
      },
      prepare,
      activate: activateRuntime,
      onActivated: pullOwedApp,
      onProved: host.onActivated,
      onSecurityNotice: host.onSecurityNotice,
      onError,
      scheduler,
      signal: abort.signal,
    })
    state.lifecycle = active
    state.recoveryFlow = createAnchoredRecoveryFlow({
      runInLane: lane.runSerial,
      mls: port,
      journal: recoveryRecords,
      walker: incoming,
      proofs: manager,
      mux,
      commitTopicID: group.commitTopicID,
      signal: abort.signal,
      publish: async (record) => {
        const publish = await recoveryRecord.recoveryPublish(record, group.commitTopicID)
        const { sequenceID } = await publish()
        return { position: sequenceID }
      },
      confirm: async ({ record, pending, key }) => {
        const verified = await port.verifyRecoveryRequest(record.attempt.request)
        if (verified == null || record.position == null)
          throw new Error('Invalid recovery confirmation request')
        const position = record.position
        const outcome = await waitForRecoveryConfirmation({
          monotonicNow,
          port,
          pending,
          groupID: verified.groupID,
          requestID: record.attempt.requestID,
          position: record.position,
          commitDigest: toB64U(record.identity),
          key,
          deadline: monotonicNow() + recoveryDeadlineMs,
          timeoutMs: recoveryTimeoutMs,
          waiters: handshakes.confirmationWaiters,
          send: () =>
            mux.publish({
              topicID: group.rendezvousTopicID,
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.recoveryConfirmRequest,
                payload: encodeRecoveryConfirmRequest({
                  requestID: record.attempt.requestID,
                  request: record.attempt.request,
                  position,
                  commitDigest: toB64U(record.identity),
                }),
              }),
            }),
        })
        state.recoveryConfirmation = outcome
        return outcome
      },
      reconcileIntent: async (record) => {
        await owed.updateIntent(recoveryJournal, (current) =>
          mergeOwedIntent({
            current,
            awaiting: {
              publishID: record.publishID,
              attemptID: record.attempt.requestID,
              trigger: 'automatic',
              entries: state.inFlightEntries ?? current?.inFlight ?? [],
            },
          }),
        )
      },
      isAnchorRecoveryNeeded: () => state.anchorRecoveryPending,
      requireAnchorRecovery: async (record) => {
        await anchorRotation.requireOvertakenRecovery({
          advance: toB64U(record.identity),
          epochAfter: record.attempt.epoch,
          rosterBefore:
            state.anchorPending?.rosterBefore ?? (await port.rosterEntries()).map(({ did }) => did),
        })
      },
      retainUnadoptedIntent: (record) => owed.retainUnadoptedIntent(record, recoveryJournal),
      releaseAnchor: (record) =>
        anchorRotation.resolveRefused({ port, advance: toB64U(record.identity) }),
      adopt: async ({ pending, position }) => {
        await anchorRotation.advanceHandle({
          port,
          floorPosition: asLogPosition(position),
          ratchet: () => pending.onAccepted(),
          identity: {
            epochAfter: pending.epoch,
            forced: true,
            recovery: true,
            advance: digestAppliedCommit(pending.commit),
          },
        })
        state.stranded = false
      },
      prepare,
      checkLifecycle: () => active.checkInLane({ trigger: 'adoptedRotation' }),
      buildRuntime: async () => {
        appPullOwed = true
        listenForControl()
        await active.whileConnected(mux.waitForAnswer(group.commitTopicID))
        await activateRuntime()
        if (active.isPublishing()) pullOwedApp()
      },
      requestFresh: async () => recovery.queueFresh(),
      retryLater: () => {
        state.unresolvedRecoveryPublication = false
        recovery.endRefusedAttempt()
      },
      requestKeyExpired: (record) =>
        state.recoveryRequestKey?.requestID === record.attempt.requestID &&
        monotonicNow() >= state.recoveryRequestKey.expiresAt,
    })
    state.anchoredCommit = createAnchoredCommitLane({
      onLost: (entry, outcome) => {
        state.lostCommit = lostCommitOf(entry, outcome)
      },
      identity: group,
      localDID,
      hub,
      mls: port,
      journal: commitJournal,
      obligations,
      proofs: manager,
      installedStatus,
      prepareAfterAdvance: async () => {
        await incoming.replace()
        await prepare()
      },
      checkInLane: (request) => {
        if (state.coordinator == null)
          throw new HubActivationError({ phase: 'proof', cause: 'Missing adoption coordinator' })
        return state.coordinator.checkInLane(request)
      },
      signal: abort.signal,
    })
  }

  return { composeAnchored }
}

import type { LogHub } from '@kumiai/hub-tunnel'
import { createMemoryRecoveryJournal, type MemoryRecoveryJournal } from '@kumiai/rpc-testing'
import type { Runtime } from '@sozai/runtime'

import type {
  AdoptionObligations,
  AdoptionTrigger,
  SecurityNotice,
} from '../../src/adoption-types.js'
import type { AppWindowPruned } from '../../src/app-cursor.js'
import type { AppDeliveryResumed, AppDeliveryStalled } from '../../src/app-lane.js'
import type { AppOutbox } from '../../src/app-outbox.js'
import type { PendingCommit } from '../../src/commit.js'
import type { SubscribeFailure } from '../../src/hub-mux.js'
import type { AppOutboxCleared } from '../../src/log-delivery.js'
import {
  createGroupPeer,
  type GroupPeer,
  type RecoveryEvent,
  type StrandObservation,
} from '../../src/peer.js'
import type { GroupProtocolDefinition } from '../../src/protocol.js'
import type { RegistrationStore } from '../../src/registration.js'
import { createMemoryAnchorStore, type MemoryAnchorStore } from './anchor.js'
import { createMemoryAppCursorStore, type MemoryAppCursorStore } from './app-cursor.js'
import { createFakeCrypto, type FakeCrypto, withFakeRotationSigner } from './fake-crypto.js'
import { createMemoryCommitJournal, type MemoryCommitJournal } from './journal.js'
import {
  createMemoryGroupMLS,
  decodeMemoryCommit,
  type MemoryGroupMLS,
} from './memory-group-mls.js'
import { createMemoryAppOutbox } from './outbox.js'

export const chat = {
  'chat/changed': { type: 'event', data: { type: 'object' } },
  'chat/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
  'chat/echo': { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
} as const satisfies GroupProtocolDefinition

export type Protocols = { chat: typeof chat }

export function adoptJournalledBlob(mls: MemoryGroupMLS, blob: Uint8Array): void {
  const parsed = decodeMemoryCommit(blob)
  if (parsed == null || parsed.epoch !== mls.epoch()) return
  mls.adopt(blob)
}

export type TestPeer = {
  adoptionObligations?: AdoptionObligations
  registrationStore?: RegistrationStore
  peer: GroupPeer<Protocols>
  crypto: FakeCrypto
  mls: MemoryGroupMLS
  journal: MemoryCommitJournal
  recoveryJournal: MemoryRecoveryJournal
  anchorStore: MemoryAnchorStore
  appOutbox: AppOutbox
  appCursorStore: MemoryAppCursorStore
  welcomes: Array<string>
}

export type MakeMLSPeerOptions = {
  adoptionObligations?: AdoptionObligations
  registrationStore?: RegistrationStore
  logSource?: string
  runtime?: Runtime
  appOutbox?: AppOutbox
  appOutboxLimit?: number
  onAppOutboxCleared?: (notice: AppOutboxCleared) => void | Promise<void>
  epoch?: number
  bodies?: Array<string>
  members?: Array<string>
  creatorDID?: string
  restartOf?: TestPeer
  mls?: MemoryGroupMLS
  crypto?: FakeCrypto
  journal?: MemoryCommitJournal
  recoveryJournal?: MemoryRecoveryJournal
  anchorStore?: MemoryAnchorStore
  appCursorStore?: MemoryAppCursorStore
  onAppWindowPruned?: (event: AppWindowPruned) => void
  onStrand?: (observation: StrandObservation) => void | Promise<void>
  onRecovery?: (event: RecoveryEvent) => void | Promise<void>
  onAppDeliveryStalled?: (event: AppDeliveryStalled) => void
  onAppDeliveryResumed?: (event: AppDeliveryResumed) => void
  onSubscribeFailed?: (failure: SubscribeFailure) => void
  onError?: (params: { error: unknown; trigger: AdoptionTrigger }) => void
  onSecurityNotice?: (notice: SecurityNotice) => void
  adoptJournalled?: (blob: Uint8Array) => void
  isLogClosed?: () => boolean
  welcomes?: Array<string>
  handlers?: Record<string, unknown>
  commitDeadlineMs?: number
  acceptsCommitter?: (committerDID: string) => boolean
  recovery?: { timeoutMs?: number; getDelayMs?: () => number; deadlineMs?: number }
}

export type MakeMLSPeerParams = {
  hub: LogHub
  localDID: string
  recoverySecret: Uint8Array
  options?: MakeMLSPeerOptions
}

export function makeMLSPeer({
  hub,
  localDID,
  recoverySecret,
  options = {},
}: MakeMLSPeerParams): TestPeer {
  const epoch = options.epoch ?? 1
  const restartOf = options.restartOf
  const crypto = options.crypto ?? restartOf?.crypto ?? createFakeCrypto({ epoch, localDID })
  const mls =
    options.mls ??
    restartOf?.mls.restart({ onAdvance: (e) => crypto.setEpoch(e) }) ??
    createMemoryGroupMLS({
      recoverySecret,
      epoch,
      localDID,
      ...(options.bodies != null ? { bodies: options.bodies } : {}),
      ...(options.members != null ? { members: options.members } : {}),
      ...(options.creatorDID != null ? { creatorDID: options.creatorDID } : {}),
      ...(options.acceptsCommitter != null ? { acceptsCommitter: options.acceptsCommitter } : {}),
      onAdvance: (e) => crypto.setEpoch(e),
    })
  const journal = options.journal ?? restartOf?.journal ?? createMemoryCommitJournal()
  const recoveryJournal =
    options.recoveryJournal ?? restartOf?.recoveryJournal ?? createMemoryRecoveryJournal()
  const anchorStore = options.anchorStore ?? restartOf?.anchorStore ?? createMemoryAnchorStore()
  const appCursorStore =
    options.appCursorStore ?? restartOf?.appCursorStore ?? createMemoryAppCursorStore()
  const appOutbox = options.appOutbox ?? restartOf?.appOutbox ?? createMemoryAppOutbox()
  const welcomes = options.welcomes ?? restartOf?.welcomes ?? []
  const peer = createGroupPeer<Protocols>({
    logSource: options.logSource ?? 'loopback:test',
    runtime: options.runtime,
    hub,
    adoptionObligations: options.adoptionObligations ?? restartOf?.adoptionObligations,
    registrationStore: options.registrationStore ?? restartOf?.registrationStore,
    crypto,
    mls,
    journal,
    recoveryJournal,
    anchorStore,
    appCursorStore,
    appOutbox,
    appOutboxLimit: options.appOutboxLimit ?? 128,
    ...(options.onAppOutboxCleared != null
      ? { onAppOutboxCleared: options.onAppOutboxCleared }
      : {}),
    ...(options.onAppWindowPruned != null ? { onAppWindowPruned: options.onAppWindowPruned } : {}),
    ...(options.onStrand != null ? { onStrand: options.onStrand } : {}),
    ...(options.onRecovery != null ? { onRecovery: options.onRecovery } : {}),
    ...(options.onAppDeliveryStalled != null
      ? { onAppDeliveryStalled: options.onAppDeliveryStalled }
      : {}),
    ...(options.onAppDeliveryResumed != null
      ? { onAppDeliveryResumed: options.onAppDeliveryResumed }
      : {}),
    ...(options.onSubscribeFailed != null ? { onSubscribeFailed: options.onSubscribeFailed } : {}),
    ...(options.onError != null ? { onError: options.onError } : {}),
    ...(options.onSecurityNotice != null ? { onSecurityNotice: options.onSecurityNotice } : {}),
    adoptJournalled: async (blob) => {
      if (options.adoptJournalled != null) {
        options.adoptJournalled(blob)
        return
      }
      adoptJournalledBlob(mls, blob)
    },
    ...(options.isLogClosed != null ? { isLogClosed: options.isLogClosed } : {}),
    localDID,
    protocols: { chat },
    handlers: { chat: options.handlers ?? {} } as never,
    ...(options.commitDeadlineMs != null ? { commitDeadlineMs: options.commitDeadlineMs } : {}),
    ...(options.recovery != null ? { recovery: options.recovery } : {}),
  })
  return {
    peer,
    adoptionObligations: options.adoptionObligations ?? restartOf?.adoptionObligations,
    registrationStore: options.registrationStore ?? restartOf?.registrationStore,
    crypto,
    mls,
    journal,
    recoveryJournal,
    anchorStore,
    appCursorStore,
    appOutbox,
    welcomes,
  }
}

export type LedgerCommitOptions = {
  framedAt?: Array<number>
  onBuild?: () => void | Promise<void>
}

export type BuildLedgerCommitParams = {
  member: Pick<TestPeer, 'mls' | 'crypto'>
  tokens: Array<string>
  options?: LedgerCommitOptions
}

export function buildLedgerCommit({
  member,
  tokens,
  options = {},
}: BuildLedgerCommitParams): () => Promise<PendingCommit> {
  return async () => {
    await options.onBuild?.()
    options.framedAt?.push(member.mls.epoch())
    const commit = member.mls.buildCommit(tokens)
    return withFakeRotationSigner({
      parent: member.crypto,
      childEpoch: member.mls.epoch() + 1,
      pending: {
        commit,
        tokens: [],
        bodies: tokens,
        kind: 'ledger',
        journal: commit,
        hubWitness: (await member.mls.hubAnchor()) == null ? null : { needsController: true },
        onDiscarded: () => {},
        onAccepted: async () => {
          adoptJournalledBlob(member.mls, commit)
        },
      },
    })
  }
}

export type BuildRemoveCommitParams = {
  member: TestPeer
  victimDID: string
  options?: LedgerCommitOptions
}

export function buildRemoveCommit({
  member,
  victimDID,
  options = {},
}: BuildRemoveCommitParams): () => Promise<PendingCommit> {
  return async () => {
    await options.onBuild?.()
    options.framedAt?.push(member.mls.epoch())
    const commit = member.mls.buildCommit([], { removes: [victimDID] })
    return withFakeRotationSigner({
      parent: member.crypto,
      childEpoch: member.mls.epoch() + 1,
      pending: {
        commit,
        tokens: [],
        bodies: [],
        kind: 'remove',
        journal: commit,
        hubWitness: (await member.mls.hubAnchor()) == null ? null : { needsController: true },
        onDiscarded: () => {},
        onAccepted: async () => {
          adoptJournalledBlob(member.mls, commit)
        },
      },
    })
  }
}

export type BuildInviteCommitParams = {
  member: TestPeer
  inviteeDID: string
  options?: LedgerCommitOptions
}

export function buildInviteCommit({
  member,
  inviteeDID,
  options = {},
}: BuildInviteCommitParams): () => Promise<PendingCommit> {
  return async () => {
    await options.onBuild?.()
    options.framedAt?.push(member.mls.epoch())
    const commit = member.mls.buildCommit([], { adds: [inviteeDID] })
    return withFakeRotationSigner({
      parent: member.crypto,
      childEpoch: member.mls.epoch() + 1,
      pending: {
        commit,
        tokens: [],
        bodies: [],
        kind: 'invite',
        journal: commit,
        hubWitness: (await member.mls.hubAnchor()) == null ? null : { needsController: true },
        onDiscarded: () => {},
        onAccepted: async () => {
          adoptJournalledBlob(member.mls, commit)
          member.welcomes.push(inviteeDID)
        },
      },
    })
  }
}

export type BuildReplaceCommitParams = {
  member: TestPeer
  inviteeDID: string
  options?: LedgerCommitOptions
}

export function buildReplaceCommit({
  member,
  inviteeDID,
  options = {},
}: BuildReplaceCommitParams): () => Promise<PendingCommit> {
  return async () => {
    await options.onBuild?.()
    options.framedAt?.push(member.mls.epoch())
    const commit = member.mls.buildCommit([], { adds: [inviteeDID], removes: [inviteeDID] })
    return withFakeRotationSigner({
      parent: member.crypto,
      childEpoch: member.mls.epoch() + 1,
      pending: {
        commit,
        tokens: [],
        bodies: [],
        kind: 'invite',
        journal: commit,
        hubWitness: (await member.mls.hubAnchor()) == null ? null : { needsController: true },
        onDiscarded: () => {},
        onAccepted: async () => {
          adoptJournalledBlob(member.mls, commit)
          member.welcomes.push(inviteeDID)
        },
      },
    })
  }
}

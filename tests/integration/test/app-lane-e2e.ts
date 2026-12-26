import type { MultiKeyIdentity } from '@kokuin/token'
import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  type Invite,
  type KeyPackageBundle,
  ledgerEntryDigest,
  mergeReceiveState,
  processWelcome,
  ROLE_ENTRY_TYPE,
  readGroupStateSummary,
  removeMember,
  restoreGroupState,
  type SerializedGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  type GroupMLSParams,
  guardedReplace,
  type LedgerEntrySlot,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import type {
  AdoptionObligations,
  Anchor,
  AnchorStore,
  AppCursorStore,
  AppOutbox,
  CommitJournal,
  CommitJournalClearParams,
  CommitJournalStore,
  CommitReadmission,
  GroupMLS,
  GroupPeer,
  GroupProtocolDefinition,
  JournalEntry,
  PendingAppFrame,
  PendingCommit,
  ReceiveLaneEnded,
  RecoveryEvent,
  RegistrationStore,
} from '@kumiai/rpc'
import { createGroupPeer } from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import type { MemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { createMemoryPeerStoresFixture, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'

import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import type { WireConnection } from './log-hub-over-wire.js'

export { createMemoryAppOutbox }

export const chat = {
  'chat/changed': { type: 'event', data: { type: 'object' } },
  'chat/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
  'chat/double': { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
} as const satisfies GroupProtocolDefinition

export type Protocols = { chat: typeof chat }

export type MemoryAnchorStore = AnchorStore & {
  stored: () => Anchor | null
  reopen(): Promise<AnchorStore>
}

export function createMemoryAnchorStore(): MemoryAnchorStore {
  const fixture = createMemoryPeerStoresFixture()
  const store = fixture.stores.anchorStore
  let anchor: Anchor | null = null
  return {
    load: () => store.load(),
    save: async (next) => {
      await store.save(next)
      anchor = structuredClone(next.anchor)
    },
    stored: () => structuredClone(anchor),
    reopen: async () => (await fixture.reopen()).anchorStore,
  }
}

export type MemoryAppCursorStore = AppCursorStore & {
  stored: (topicID: string) => string | null
  reopen(): Promise<AppCursorStore>
  rejectNext(params: { landed: boolean }): void
}

export function createMemoryAppCursorStore(): MemoryAppCursorStore {
  const fixture = createMemoryPeerStoresFixture()
  const store = fixture.stores.appCursorStore
  const positions = new Map<string, string>()
  return {
    load: (key) => store.load(key),
    save: async (params) => {
      await store.save(params)
      positions.set(params.topicID, params.position)
    },
    stored: (topicID) => positions.get(topicID) ?? null,
    reopen: async () => (await fixture.reopen()).appCursorStore,
    rejectNext: fixture.rejectCursor,
  }
}

export function encodeJournal(derived: GroupHandle): Uint8Array {
  const serialized = serializeGroupState(derived)
  return new TextEncoder().encode(
    JSON.stringify({ ...serialized, mlsState: Array.from(serialized.mlsState) }),
  )
}

export function decodeJournal(bytes: Uint8Array): SerializedGroupState {
  const serialized = JSON.parse(new TextDecoder().decode(bytes)) as Omit<
    SerializedGroupState,
    'mlsState'
  > & { mlsState: Array<number> }
  return { ...serialized, mlsState: new Uint8Array(serialized.mlsState) }
}

export type MemoryCommitJournal = CommitJournal &
  CommitJournalStore & { slot: () => JournalEntry | null }

export type MemoryCommitJournalOptions = {
  readmit?: (entry: JournalEntry) => Promise<CommitReadmission>
}

export function createMemoryCommitJournal(
  options: MemoryCommitJournalOptions = {},
): MemoryCommitJournal {
  let entry: JournalEntry | null = null
  let refused: Array<JournalEntry> = []
  return {
    put: async (next: JournalEntry) => {
      entry = structuredClone(next)
    },
    markAccepted: async ({ publishID, sequenceID }) => {
      if (entry?.publishID !== publishID) return
      entry = { ...entry, acceptedAs: sequenceID }
    },
    get: async () => structuredClone(entry),
    clear: async ({ publishID, outcome }: CommitJournalClearParams) => {
      if (entry?.publishID !== publishID) return
      if (outcome === 'refused') refused.push({ ...entry, refused: true })
      entry = null
    },
    listRefused: async () => structuredClone(refused),
    acceptRefused: async ({ publishID, sequenceID }) => {
      const accepted = refused.find((kept) => kept.publishID === publishID)
      if (accepted == null) throw new Error('No refused commit with this publish ID')
      if (entry != null) throw new Error('Another commit is stored')
      entry = { ...accepted, acceptedAs: sequenceID }
      refused = refused.filter((kept) => kept !== accepted)
    },
    forgetRefused: async () => {
      refused = []
    },
    readmit: async ({ publishID }) => {
      if (entry?.publishID !== publishID) throw new Error('No stored commit with this publish ID')
      return (await options.readmit?.(structuredClone(entry))) ?? 'admitted'
    },
    slot: () => structuredClone(entry),
  }
}

export type StateStore = {
  save: (handle: GroupHandle) => void
  saveOpened: (state: Uint8Array) => void
  saved: () => SerializedGroupState | null
}

export function createMemoryStateStore(): StateStore {
  let blob: SerializedGroupState | null = null
  return {
    save: (handle) => {
      blob = serializeGroupState(handle)
    },
    saveOpened: (state) => {
      if (blob == null) throw new Error('nothing persisted')
      blob = mergeReceiveState(blob, state)
    },
    saved: () => blob,
  }
}

export type Member = {
  identity: MultiKeyIdentity
  mls: GroupMLS
  peer: GroupPeer<Protocols>
  handle: () => GroupHandle
  adopt: (handle: GroupHandle) => Promise<void>
  anchorStore: MemoryAnchorStore
  appOutbox: AppOutbox
  appCursorStore: MemoryAppCursorStore
  journal: MemoryCommitJournal
  recoveryJournal: MemoryRecoveryJournal
  stateStore: StateStore
  pendingStore?: Map<string, PendingAppFrame>
  entrySlot: LedgerEntrySlot
  disconnect: () => Promise<void>
}

export type MakeMemberParams = {
  isLogClosed?: () => boolean
  logSource?: string
  registrationStore?: RegistrationStore
  adoptionObligations?: AdoptionObligations
  hub: { connect: (identity: MultiKeyIdentity) => WireConnection }
  identity: MultiKeyIdentity
  group: GroupHandle
  entrySlot: LedgerEntrySlot
  handlers?: Record<string, unknown>
  restartOf?: Member
  recoveryJournal?: MemoryRecoveryJournal
  beforeAdopt?: (next: GroupHandle) => void | Promise<void>
  durablePending?: boolean
  recoveryBinding?: GroupMLSParams['recoveryBinding']
  recovery?: { timeoutMs?: number; deadlineMs?: number; getDelayMs?: () => number }
  onRecovery?: (event: RecoveryEvent) => void | Promise<void>
  onReceiveEnded?: (event: ReceiveLaneEnded) => void
}

export function makeMember(params: MakeMemberParams): Member {
  const { hub, identity, entrySlot, restartOf } = params
  let handle = params.group
  const anchorStore = restartOf?.anchorStore ?? createMemoryAnchorStore()
  const appCursorStore = restartOf?.appCursorStore ?? createMemoryAppCursorStore()
  const journal = restartOf?.journal ?? createMemoryCommitJournal()
  const recoveryJournal =
    restartOf?.recoveryJournal ?? params.recoveryJournal ?? createMemoryRecoveryJournal()
  const stateStore = restartOf?.stateStore ?? createMemoryStateStore()
  const pendingStore =
    restartOf?.pendingStore ??
    (params.durablePending ? new Map<string, PendingAppFrame>() : undefined)

  const getHandle = () => handle
  const adoptHandle = async (next: GroupHandle) => {
    await params.beforeAdopt?.(next)
    handle = next
  }
  stateStore.save(handle)

  const access = simpleHandleAccess({
    handle: getHandle,
    adopt: adoptHandle,
    persist: (next) => stateStore.save(next),
  })
  const adopt = (next: GroupHandle) => guardedReplace({ access, next })
  const pending =
    pendingStore == null
      ? undefined
      : {
          persistOpened: async (state: Uint8Array, record: PendingAppFrame) => {
            stateStore.saveOpened(state)
            pendingStore.set(record.frame.id, record)
          },
          list: async () => [...pendingStore.values()],
          complete: async (id: string) => {
            pendingStore.delete(id)
          },
        }
  const crypto = createGroupCrypto({ access, pending })
  const mls = createGroupMLS({
    access,
    identity,
    entrySlot,
    recoveryBinding: params.recoveryBinding,
  })

  const connection = hub.connect(identity)
  const appOutbox = restartOf?.appOutbox ?? createMemoryAppOutbox()
  const peer = createGroupPeer<Protocols>({
    logSource: params.logSource ?? 'loopback:test',
    isLogClosed: params.isLogClosed,
    registrationStore: params.registrationStore,
    adoptionObligations: params.adoptionObligations,
    appOutboxLimit: 128,
    onRecovery: params.onRecovery,
    onReceiveEnded: params.onReceiveEnded,
    recovery: params.recovery,
    hub: connection,
    crypto,
    mls,
    journal,
    recoveryJournal,
    anchorStore,
    appCursorStore,
    appOutbox,
    localDID: identity.id,
    protocols: { chat },
    handlers: { chat: params.handlers ?? {} } as never,
    adoptJournalled: async (blob: Uint8Array) => {
      const serialized = decodeJournal(blob)
      if (readGroupStateSummary(serialized).epoch <= handle.epoch) return
      await adopt(
        await restoreGroupState({
          resolveControllerChain: fixtureResolveControllerChain,
          serialized,
          resolveLedgerEntries: entrySlot.resolve,
        }),
      )
    },
  })

  return {
    identity,
    mls,
    peer,
    handle: getHandle,
    adopt,
    anchorStore,
    appCursorStore,
    appOutbox,
    journal,
    recoveryJournal,
    stateStore,
    pendingStore,
    entrySlot,
    disconnect: connection.disconnect,
  }
}

export async function restoreMemberHandle(
  member: Member,
  entrySlot: LedgerEntrySlot,
): Promise<GroupHandle> {
  const saved = member.stateStore.saved()
  if (saved == null) throw new Error('nothing persisted')
  return await restoreGroupState({
    resolveControllerChain: fixtureResolveControllerChain,
    serialized: saved,
    resolveLedgerEntries: entrySlot.resolve,
  })
}

export type GroupBuilder = {
  publish: (invite: Invite) => void
  get: (id: string) => string | undefined
  all: () => Array<string>
}

export function createEntryBodies(): GroupBuilder {
  const tokens = new Map<string, string>()
  return {
    publish: (invite: Invite) => {
      for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
    },
    get: (id: string) => tokens.get(id),
    all: () => [...tokens.values()],
  }
}

export type CreateFoundingGroupParams = {
  creator: MultiKeyIdentity
  groupID: string
  entrySlot: LedgerEntrySlot
}

export async function createFoundingGroup({
  creator,
  groupID,
  entrySlot,
}: CreateFoundingGroupParams): Promise<GroupHandle> {
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: creator,
      groupID,
      resolveLedgerEntries: entrySlot.resolve,
    }),
  )
  return group
}

export type InviteMaterial = {
  invite: Invite
  bundle: KeyPackageBundle
}

export async function mintInvite(params: {
  admin: GroupHandle
  adminIdentity: MultiKeyIdentity
  invitee: MultiKeyIdentity
  bodies: GroupBuilder
}): Promise<InviteMaterial> {
  const { invite } = await createInvite({
    group: params.admin,
    identity: params.adminIdentity,
    recipientDID: params.invitee.id,
    permission: 'member',
  })
  params.bodies.publish(invite)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: params.invitee }),
  )
  return { invite, bundle }
}

export type BuildInviteCommitParams = {
  member: Member
  material: InviteMaterial
  deliverWelcome: (welcome: Uint8Array) => void
}

export function buildInviteCommit({
  member,
  material,
  deliverWelcome,
}: BuildInviteCommitParams): () => Promise<PendingCommit> {
  return async () => {
    const committed = await commitInvite({
      identity: member.identity,
      now: Date.now,
      group: member.handle(),
      keyPackage: material.bundle.publicPackage,
      invite: material.invite,
    })
    return {
      commit: committed.commitMessage,
      tokens: committed.carriedTokens,
      bodies: material.invite.ledgerEntries,
      kind: 'invite',
      journal: encodeJournal(committed.newGroup),
      hubWitness: null,
      onDiscarded: () => {},
      onAccepted: async () => {
        await member.adopt(committed.newGroup)
        deliverWelcome(committed.welcomeMessage)
      },
    }
  }
}

export function buildRemoveCommit(member: Member, victimDID: string): () => Promise<PendingCommit> {
  return async () => {
    const leafIndex = member.handle().findMemberLeafIndex(victimDID)
    if (leafIndex == null) throw new Error(`no leaf for ${victimDID}`)
    const committed = await removeMember({
      identity: member.identity,
      group: member.handle(),
      leafIndex,
    })
    return {
      commit: committed.commitMessage,
      tokens: committed.carriedTokens,
      bodies: [],
      kind: 'remove',
      journal: encodeJournal(committed.newGroup),
      hubWitness: null,
      onDiscarded: () => {},
      onAccepted: async () => {
        await member.adopt(committed.newGroup)
      },
    }
  }
}

export type BuildLedgerCommitParams = {
  member: Member
  identity: MultiKeyIdentity
  subject: string
  value: string
}

export function buildLedgerCommit({
  member,
  identity,
  subject,
  value,
}: BuildLedgerCommitParams): () => Promise<PendingCommit> {
  return async () => {
    const token = await signLedgerEntry({
      identity,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: member.handle().groupID,
        subject,
        value,
      },
    })
    const committed = await commitLedgerEntries({
      identity: member.identity,
      group: member.handle(),
      tokens: [token],
    })
    return {
      commit: committed.commitMessage,
      tokens: committed.carriedTokens,
      bodies: [token],
      kind: 'ledger',
      journal: encodeJournal(committed.newGroup),
      hubWitness: null,
      onDiscarded: () => {},
      onAccepted: async () => {
        await member.adopt(committed.newGroup)
      },
    }
  }
}

export async function joinFromWelcome(params: {
  identity: MultiKeyIdentity
  invite: Invite
  welcome: Uint8Array
  bundle: KeyPackageBundle
  entrySlot: LedgerEntrySlot
}): Promise<GroupHandle> {
  const { group } = await processWelcome({
    identity: params.identity,
    invite: params.invite,
    welcome: params.welcome,
    keyPackageBundle: params.bundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: params.entrySlot.resolve,
    },
  })
  return group
}

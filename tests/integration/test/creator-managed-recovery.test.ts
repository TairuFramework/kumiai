import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import {
  buildCurrentGroupAnchorExtension,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  type GroupPermission,
  ledgerEntryDigest,
  processWelcome,
  REMOVAL_ENTRY_TYPE,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  buildRemoveCommit,
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import {
  createGroupPeer,
  decodeHandshakeFrame,
  type GroupMLS,
  HANDSHAKE_KIND,
  rendezvousTopic,
} from '@kumiai/rpc'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { expect, onTestFinished, test } from 'vitest'

import {
  chat,
  createMemoryAnchorStore,
  createMemoryAppCursorStore,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  encodeJournal,
  type Protocols,
} from './app-lane-e2e.js'
import { createWireHub, type WireHub } from './log-hub-over-wire.js'

const GROUP_ID = 'creator-managed-recovery'

const published = new Map<string, string>()

type Device = { identity: MultiKeyIdentity; group: GroupHandle }

type AdmitParams = { creator: Device; permission: GroupPermission; others: Array<Device> }

async function admit({ creator, permission, others }: AdmitParams): Promise<Device> {
  const identity = await randomDeviceIdentity()
  const { invite } = await createInvite({
    group: creator.group,
    identity: creator.identity,
    recipientDID: identity.id,
    permission,
  })
  for (const token of invite.ledgerEntries) published.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity })
  const { newGroup, commitMessage, welcomeMessage } = await commitInvite({
    identity: creator.identity,
    now: Date.now,
    group: creator.group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  creator.group = newGroup
  for (const { group } of others) await group.processMessage({ message: commitMessage })
  const { group } = await processWelcome({
    identity,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle: bundle,
    options: {
      resolveLedgerEntries: async (ids) => ids.flatMap((id) => published.get(id) ?? []),
    },
  })
  return { identity, group }
}

type ConnectParams = {
  hub: WireHub
  device: Device
  replies: Array<string>
  replyDelayMs?: number
  modified?: boolean
}

async function connect({
  hub,
  device,
  replies,
  replyDelayMs = 0,
  modified = false,
}: ConnectParams) {
  const { identity } = device
  const access = simpleHandleAccess({
    handle: () => device.group,
    adopt: (next) => {
      device.group = next
    },
  })
  const port = createGroupMLS({ access, identity, entrySlot: createLedgerEntrySlot() })
  const mls: GroupMLS = modified ? { ...port, trustedResponders: undefined } : port
  const connection = hub.connect(identity)
  const publish = connection.publish.bind(connection)
  const topicID = rendezvousTopic(await port.exportRecoverySecret())
  connection.publish = async (params) => {
    if (
      params.topicID === topicID &&
      decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryReply
    )
      replies.push(normalizeDID(identity.id))
    return await publish(params)
  }
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    hub: connection,
    crypto: createGroupCrypto({ access }),
    mls,
    localDID: identity.id,
    protocols: { chat },
    handlers: {
      chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/double': () => ({}) },
    },
    journal: createMemoryCommitJournal(),
    recoveryJournal: createMemoryRecoveryJournal(),
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    adoptJournalled: async () => {},
    recovery: { timeoutMs: 5000, deadlineMs: 20_000, getDelayMs: () => replyDelayMs },
  })
  onTestFinished(() => peer.dispose())
  await peer.resync()
  return { peer, access }
}

test('a desktop that skipped a removal recovers from a manager, not from the removed phone', async () => {
  const identity = await randomDeviceIdentity()
  const { group } = await createGroup({
    now: Date.now,
    identity,
    groupID: GROUP_ID,
    extensions: [
      buildCurrentGroupAnchorExtension({ creatorDID: identity.id, creatorManaged: true }),
    ],
  })
  const desktop: Device = { identity, group }
  const manager = await admit({ creator: desktop, permission: 'admin', others: [] })
  const phone = await admit({ creator: desktop, permission: 'member', others: [manager] })
  const phoneDID = normalizeDID(phone.identity.id)
  const managerDID = normalizeDID(manager.identity.id)

  const hub = createWireHub({ authorize: () => true })
  onTestFinished(() => hub.dispose())
  const replies: Array<string> = []
  const { peer: desktopPeer } = await connect({ hub, device: desktop, replies })
  const { peer: phonePeer } = await connect({
    hub,
    device: phone,
    replies,
    modified: true,
  })
  const { peer: managerPeer, access } = await connect({
    hub,
    device: manager,
    replies,
    replyDelayMs: 300,
  })

  const buildRemoval = buildRemoveCommit({
    identity: manager.identity,
    access,
    memberDID: phone.identity.id,
    prepare: async () => ({
      ledgerEntries: [
        await signLedgerEntry({
          identity: manager.identity,
          entry: {
            type: REMOVAL_ENTRY_TYPE,
            groupID: GROUP_ID,
            subject: phone.identity.id,
            value: 'removed',
          },
        }),
      ],
      options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
    }),
  })
  await managerPeer.commit({ build: async () => ({ ...(await buildRemoval()), bodies: [] }) })
  await phonePeer.resync()
  expect(phone.group.findMemberLeafIndex(phone.identity.id)).toBeDefined()
  expect(await desktopPeer.catchUpCommits()).toBe('stranded')
  expect(desktop.group.findMemberLeafIndex(phone.identity.id)).toBeDefined()

  expect(await desktopPeer.recover()).toMatchObject({ advanced: true })
  expect(replies).toEqual([phoneDID, managerDID])
  expect(desktop.group.findMemberLeafIndex(phone.identity.id)).toBeUndefined()
  expect([...desktop.group.removedDIDs]).toEqual([phoneDID])
  expect(desktop.group.epoch).toBe(manager.group.epoch)
  expect(await desktopPeer.catchUpCommits()).toBe('current')
})

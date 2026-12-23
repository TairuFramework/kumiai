import { createRevoke, epochHeads } from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import {
  deriveChainID,
  type HubKeyPair,
  HubStatementError,
  hubKeyPairFromSeed,
  type SignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import { concatBytes } from '@sozai/bytes'
import { makeCustomExtension, nodeTypes } from 'ts-mls'
import { expect, test } from 'vitest'

import { createEngineCommit } from '../src/engine/commit.js'
import { treeView } from '../src/engine/tree.js'
import { encodeControlEnvelope } from '../src/envelope.js'
import { buildCommitPolicyContext, engineContextFor, engineStateFor } from '../src/group-handle.js'
import { buildLedgerHeadExtension, extendHead, readLedgerHead } from '../src/head.js'
import {
  commitHubHandover,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  decodeHubControllerChain,
  encodeHubControllerChain,
  exportGroupInfo,
  type GroupHandle,
  HUB_CONTROLLER_EXTENSION_TYPE,
  joinGroupExternal,
  processWelcome,
  readGroupAnchorExtension,
  readHubControllerHistory,
  readHubControllerKey,
  removeLapsedLeaves,
  removeMember,
  revokeWithProof,
  serializeGroupState,
  verifyHubControllerChain,
} from '../src/index.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { prepareLifecycleGate } from '../src/lifecycle.js'
import { DEVICE_ENTRY_TYPE } from '../src/registry.js'
import { fixtureCarriedTokens, fixtureOptions } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import { engineState, restoreFromState } from './fixtures/engine.js'
import { agent, timedBinding } from './fixtures/lifecycle-pipeline.js'
import { groupAtFloor } from './fixtures/lifecycle-scenario.js'

const filled = (value: number) => new Uint8Array(32).fill(value)
const genesis = hubKeyPairFromSeed(filled(10)).publicKey
const controllers = [11, 12, 13].map((seed) => hubKeyPairFromSeed(filled(seed)))
const [c0, c1, c2] = controllers
if (c0 == null || c1 == null || c2 == null) throw new Error('Missing keys')
const hub = { genesisKey: genesis, initialControllerKey: c0.publicKey }

type HandoverParams = {
  epoch: bigint
  index?: number
  signer?: HubKeyPair
  next?: HubKeyPair
}

function handover({
  epoch,
  index = 1,
  signer = c0,
  next = c1,
}: HandoverParams): SignedHubStatement {
  if (signer == null || next == null) throw new Error('Missing keys')
  return signHubStatement({
    secretKey: signer.secretKey,
    statement: {
      kind: 'controllerHandover',
      chainID: deriveChainID(genesis),
      epoch: Number(epoch),
      controllerKey: next.publicKey,
      index,
    },
  })
}

async function fixture(controlled = true) {
  const tokens = new Map<string, string>()
  const seconds = Math.floor(Date.now() / 1000)
  const epoch = controlled
    ? await buildEpoch({ members: 1, renewEvery: seconds + 1000 })
    : undefined
  const member = epoch?.members[0]
  const identity = member == null ? await agent(41) : member.identity
  const controller =
    member == null || epoch == null
      ? undefined
      : {
          id: epoch.did,
          head: fixtureHead(epoch.log.chain),
          member: { add: member.add, g: 0 },
          iat: seconds,
        }
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'hub-controller',
      resolveLedgerEntries: async (ids) =>
        ids.map((id) => {
          const token = tokens.get(id)
          if (token == null) throw new Error('Missing fixture token')
          return token
        }),
      hub,
      controller,
      controllerLog: epoch?.log,
    }),
  )
  return { group, identity, tokens, epoch }
}

type InviteMemberParams = {
  group: GroupHandle
  creator: MultiKeyIdentity
  controlled?: boolean
  expiry?: number
}

async function inviteMember({ group, creator, controlled = true, expiry }: InviteMemberParams) {
  const identity = await agent(61 + group.memberCount)
  const controller = await timedBinding({
    identity,
    iat: Math.floor(Date.now() / 1000),
    exp: expiry ?? Math.floor(Date.now() / 1000) + 1000,
  })
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity, controller }),
  )
  const { invite } = await createInvite({
    group,
    identity: creator,
    recipientDID: identity.id,
    ...(controlled ? {} : { permission: 'member' as const }),
  })
  const result = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const joined = await processWelcome({
    identity,
    invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: group.resolveLedgerEntries,
    },
  })
  return { ...result, joined: joined.group, identity, controller }
}

async function rawHandover(params: {
  group: GroupHandle
  signed: SignedHubStatement
  token?: string
}) {
  const { group, signed, token } = params
  let extensions = group.extensions()
  const entryIDs = token == null ? [] : [ledgerEntryDigest(token)]
  if (token != null) {
    const head = readLedgerHead(group)
    if (head == null) throw new Error('Missing ledger head')
    const next = buildLedgerHeadExtension(extendHead({ head: head.head, entryIDs }))
    extensions = extensions.map((ext) => (ext.type === next.type ? next : ext))
  }
  return createEngineCommit({
    state: structuredClone(engineStateFor(group)),
    context: engineContextFor(group),
    proposals: [],
    extensions: [
      ...extensions,
      { type: HUB_CONTROLLER_EXTENSION_TYPE, data: encodeHubControllerChain([signed]) },
    ],
    ratchetTreeExtension: false,
    authenticatedData: encodeControlEnvelope({ v: 1, entries: entryIDs }),
  })
}

test('controller history lists the initial key then each handover in order', async () => {
  let { group } = await fixture(false)
  expect(readHubControllerHistory(group)).toEqual([c0.publicKey])

  for (const [index, signer, next] of [
    [1, c0, c1],
    [2, c1, c2],
  ] as const) {
    const result = await commitHubHandover({
      identity: identityForGroup(group),
      group,
      handover: handover({ epoch: group.epoch, index, signer, next }),
    })
    group = result.newGroup
  }

  const history = readHubControllerHistory(group)
  expect(history).toEqual([c0.publicKey, c1.publicKey, c2.publicKey])
})

test('controller history is null without a controller anchor', async () => {
  for (const hub of [undefined, { genesisKey: genesis, initialControllerKey: null }]) {
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: await agent(41),
        groupID: 'no-controller-history',
        hub,
      }),
    )
    expect(readHubControllerHistory(group)).toBeNull()
  }
})

test.each([
  { initialControllerKey: undefined, reader: readHubControllerKey },
  { initialControllerKey: null, reader: readHubControllerKey },
  { initialControllerKey: undefined, reader: readHubControllerHistory },
  { initialControllerKey: null, reader: readHubControllerHistory },
])(
  '$reader.name refuses an extension without a controller anchor: $initialControllerKey',
  async ({ initialControllerKey, reader }) => {
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: await agent(41),
        groupID: 'unanchored-controller-extension',
        hub:
          initialControllerKey === undefined
            ? undefined
            : { genesisKey: genesis, initialControllerKey },
      }),
    )
    const handle = {
      anchor: group.anchor,
      extensions: () => [
        {
          type: HUB_CONTROLLER_EXTENSION_TYPE,
          data: encodeHubControllerChain([handover({ epoch: group.epoch })]),
        },
      ],
    }
    expect(() => reader(handle)).toThrow(HubStatementError)
  },
)

test('controller history rejects a handover at the wrong position', async () => {
  const { group } = await fixture(false)
  expect(() =>
    readHubControllerHistory({
      anchor: group.anchor,
      extensions: () => [
        {
          type: HUB_CONTROLLER_EXTENSION_TYPE,
          data: encodeHubControllerChain([handover({ epoch: group.epoch, index: 2 })]),
        },
      ],
    }),
  ).toThrow(HubStatementError)
})

test('a handover commit moves the controller key for every member and leaves the anchor alone', async () => {
  const initial = await fixture()
  const first = await inviteMember({ group: initial.group, creator: initial.identity })
  const second = await inviteMember({ group: first.newGroup, creator: initial.identity })
  await first.joined.processMessage({
    message: second.commitMessage,
    resolveCarriedTokens: async () => fixtureCarriedTokens(second.commitMessage),
  })
  let group = second.newGroup
  const peers = [first.joined, second.joined]
  const anchor = readGroupAnchorExtension(group)?.data
  const secret = await group.deriveRecoverySecret()
  for (const member of [group, ...peers]) expect(readHubControllerKey(member)).toEqual(c0.publicKey)
  for (const [index, signer, next] of [
    [1, c0, c1],
    [2, c1, c2],
  ] as const) {
    const result = await commitHubHandover({
      identity: identityForGroup(group),
      group,
      handover: handover({ epoch: group.epoch, index, signer, next }),
    })
    group = result.newGroup
    for (const peer of peers) await peer.processMessage({ message: result.commitMessage })
    for (const member of [group, ...peers]) {
      expect(readHubControllerKey(member)).toEqual(next.publicKey)
      expect(readGroupAnchorExtension(member)?.data).toEqual(anchor)
      expect(await member.deriveRecoverySecret()).toEqual(secret)
    }
  }
})

test.each([false, true])(
  'an external joiner supports handover: previous handover=%s',
  async (previousHandover) => {
    let { group, identity } = await fixture(false)
    if (previousHandover)
      group = (
        await commitHubHandover({
          identity: identityForGroup(group),
          group,
          handover: handover({ epoch: group.epoch }),
        })
      ).newGroup
    const expected = previousHandover ? c1.publicKey : c0.publicKey
    const added = await inviteMember({ group, creator: identity, controlled: false })
    group = added.newGroup
    expect(readHubControllerKey(added.joined)).toEqual(expected)
    const { groupInfo } = await exportGroupInfo({ group })
    const rejoined = await joinGroupExternal(
      fixtureOptions({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        now: Date.now,
        identity: added.identity,
        controller: added.controller,
        groupInfo,
        credential: added.joined.credential,
        resync: true,
        ledgerEntries: group.ledgerTokens,
      }),
    )
    await group.processMessage({
      message: rejoined.commitMessage,
      resolveCarriedTokens: async () => fixtureCarriedTokens(rejoined.commitMessage),
    })
    expect(readHubControllerKey(rejoined.group)).toEqual(expected)
    const leaf = engineState(rejoined.group).ratchetTree[rejoined.group.ownLeafIndex * 2]
    expect(
      leaf?.nodeType === nodeTypes.leaf &&
        leaf.leaf.capabilities.extensions.includes(HUB_CONTROLLER_EXTENSION_TYPE),
    ).toBe(true)
    const moved = await commitHubHandover({
      identity: identityForGroup(group),
      group,
      handover: previousHandover
        ? handover({ epoch: group.epoch, index: 2, signer: c1, next: c2 })
        : handover({ epoch: group.epoch }),
    })
    await rejoined.group.processMessage({ message: moved.commitMessage })
    expect(readHubControllerKey(rejoined.group)).toEqual(
      previousHandover ? c2.publicKey : c1.publicKey,
    )
  },
)

test.each([false, true])(
  'a receiving member refuses a non-admin hub controller change: device entry=%s',
  async (withDeviceEntry) => {
    const initial = await fixture(false)
    const added = await inviteMember({
      group: initial.group,
      creator: initial.identity,
      controlled: false,
    })
    const group = added.joined
    const signed = handover({ epoch: group.epoch })
    const token = withDeviceEntry
      ? await signLedgerEntry({
          identity: added.identity,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: group.groupID,
            subject: added.identity.id,
            value: { op: 'register', controller: added.controller.id },
          },
        })
      : undefined
    if (token != null) initial.tokens.set(ledgerEntryDigest(token), token)
    const epoch = added.newGroup.epoch
    const raw = await rawHandover({ group, signed, token })
    await expect(added.newGroup.processMessage({ message: raw.commit })).rejects.toThrow(
      'Commit rejected by group commit policy',
    )
    expect(added.newGroup.epoch).toBe(epoch)
    expect(readHubControllerKey(added.newGroup)).toEqual(c0.publicKey)
    const good = await rawHandover({ group: added.newGroup, signed, token })
    await group.processMessage({ message: good.commit })
    expect(group.epoch).toBe(epoch + 1n)
    expect(readHubControllerKey(group)).toEqual(c1.publicKey)
    if (withDeviceEntry) expect(group.registry.devices.has(added.identity.id)).toBe(true)
  },
)

test('a receiving member refuses a bad handover the sender gate would have stopped', async () => {
  const initial = await fixture()
  const added = await inviteMember({ group: initial.group, creator: initial.identity })
  const group = added.newGroup
  const bad = handover({ epoch: group.epoch, index: 1, signer: c1 })
  await expect(
    commitHubHandover({ identity: identityForGroup(group), group, handover: bad }),
  ).rejects.toThrow()
  const raw = await rawHandover({ group, signed: bad })
  const epoch = added.joined.epoch
  await expect(added.joined.processMessage({ message: raw.commit })).rejects.toThrow()
  expect(added.joined.epoch).toBe(epoch)
  expect(readHubControllerKey(added.joined)).toEqual(c0.publicKey)
})

test('a lapsed leaf cannot hand over', async () => {
  const initial = await fixture()
  const lapsed = await groupAtFloor({ ...initial, timeFloor: Math.floor(Date.now() / 1000) + 1001 })
  await expect(
    commitHubHandover({
      identity: identityForGroup(lapsed),
      group: lapsed,
      handover: handover({ epoch: lapsed.epoch }),
    }),
  ).rejects.toMatchObject({ name: 'LeafLapsedError' })
})

test('the chain codec refuses malformed bytes', () => {
  const encoded = encodeHubControllerChain([handover({ epoch: 1n })])
  expect(decodeHubControllerChain(encoded)).toEqual([handover({ epoch: 1n })])
  for (const bytes of [
    Uint8Array.of(0),
    Uint8Array.of(65),
    concatBytes([encoded, Uint8Array.of(0)]),
    encoded.slice(0, -1),
  ]) {
    expect(() => decodeHubControllerChain(bytes)).toThrow(HubStatementError)
  }
  expect(() => encodeHubControllerChain([])).toThrow(HubStatementError)
  expect(() =>
    encodeHubControllerChain(Array.from({ length: 65 }, () => handover({ epoch: 1n }))),
  ).toThrow(HubStatementError)
})

test.each([null, undefined])(
  'a group without a hub controller refuses the extension: %s',
  async (initialControllerKey) => {
    const identity = await agent(41)
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'no-hub-controller',
        hub:
          initialControllerKey === undefined
            ? undefined
            : { genesisKey: genesis, initialControllerKey },
      }),
    )
    expect(readHubControllerKey(group)).toBeNull()
    await expect(
      commitHubHandover({
        identity: identityForGroup(group),
        group,
        handover: handover({ epoch: group.epoch }),
      }),
    ).rejects.toThrow()
  },
)

test('restored handles refuse a chain that does not verify', async () => {
  const { group } = await fixture(false)
  const bad = handover({ epoch: group.epoch, index: 1, signer: c1 })
  expect(() => verifyHubControllerChain({ anchor: group.anchor, entries: [bad] })).toThrow(
    HubStatementError,
  )
  const state = structuredClone(engineState(group))
  state.groupContext.extensions.push(
    makeCustomExtension({
      extensionType: HUB_CONTROLLER_EXTENSION_TYPE,
      extensionData: encodeHubControllerChain([bad]),
    }),
  )
  await expect(restoreFromState({ state, credential: group.credential })).rejects.toThrow(
    HubStatementError,
  )
})

test('a controlled creator can hand over immediately', async () => {
  const { group } = await fixture()
  const moved = await commitHubHandover({
    identity: identityForGroup(group),
    group,
    handover: handover({ epoch: group.epoch }),
  })
  expect(readHubControllerKey(moved.newGroup)).toEqual(c1.publicKey)
})

test('a second device of the controller can hand over', async () => {
  const initial = await fixture()
  const added = await inviteMember({ group: initial.group, creator: initial.identity })
  expect(added.joined.ownLeafIndex).not.toBe(added.newGroup.ownLeafIndex)
  const moved = await commitHubHandover({
    identity: identityForGroup(added.joined),
    group: added.joined,
    handover: handover({ epoch: added.joined.epoch }),
  })
  await added.newGroup.processMessage({ message: moved.commitMessage })
  expect(readHubControllerKey(moved.newGroup)).toEqual(c1.publicKey)
  expect(readHubControllerKey(added.newGroup)).toEqual(c1.publicKey)
})

test.each([
  { controlled: true, kind: 'commit' },
  { controlled: false, kind: 'commit' },
  { controlled: true, kind: 'proposal' },
  { controlled: false, kind: 'proposal' },
] as const)(
  'a $kind without an authorised committer cannot hand over: controlled=$controlled',
  async ({ controlled, kind }) => {
    const { group } = await fixture(controlled)
    const gate = await prepareLifecycleGate({
      group,
      entries: [],
      candidateRegistry: group.registry,
      context: buildCommitPolicyContext(group, {
        baseRoster: group.roster,
        candidateRoster: group.roster,
        entryIDs: [],
        enactedDeviceEntries: [],
        enactedRemovals: [],
      }),
    })
    const proposal = {
      kind: 'groupContextExtensions' as const,
      sender: { kind: 'member' as const, leafIndex: group.ownLeafIndex },
      extensions: [
        ...group.extensions(),
        {
          type: HUB_CONTROLLER_EXTENSION_TYPE,
          data: encodeHubControllerChain([handover({ epoch: group.epoch })]),
        },
      ],
    }
    const candidate = treeView(engineStateFor(group))
    const incoming =
      kind === 'commit'
        ? { kind, committer: null, proposals: [proposal], candidate }
        : { kind, proposal, candidate }
    await expect(gate.check(incoming)).rejects.toThrow('Unauthorised hub controller change')
  },
)

test('a non-admin cannot hand over on send', async () => {
  const initial = await fixture(false)
  const added = await inviteMember({
    group: initial.group,
    creator: initial.identity,
    controlled: false,
  })
  await expect(
    commitHubHandover({
      identity: identityForGroup(added.joined),
      group: added.joined,
      handover: handover({ epoch: added.joined.epoch }),
    }),
  ).rejects.toThrow('Unauthorised hub controller change')
})

test('a removal can append a controller handover', async () => {
  const initial = await fixture(false)
  const added = await inviteMember({
    group: initial.group,
    creator: initial.identity,
    controlled: false,
  })
  const result = await removeMember({
    identity: identityForGroup(added.newGroup),
    group: added.newGroup,
    leafIndex: added.joined.ownLeafIndex,
    hubHandover: handover({ epoch: added.newGroup.epoch }),
  })
  expect(readHubControllerHistory(result.newGroup)).toEqual([c0.publicKey, c1.publicKey])
  expect(result.newGroup.findMemberLeafIndex(added.identity.id)).toBeUndefined()
})

test('a removal with a handover still requires an admin on a controller-less group', async () => {
  const initial = await fixture(false)
  const added = await inviteMember({
    group: initial.group,
    creator: initial.identity,
    controlled: false,
  })
  await expect(
    removeMember({
      identity: identityForGroup(added.joined),
      group: added.joined,
      leafIndex: added.newGroup.ownLeafIndex,
      hubHandover: handover({ epoch: added.joined.epoch }),
    }),
  ).rejects.toThrow('the committer must be an admin in the group roster')
})

test('a lapse removal can append a controller handover', async () => {
  const initial = await fixture()
  const added = await inviteMember({
    group: initial.group,
    creator: initial.identity,
    expiry: Math.floor(Date.now() / 1000) + 500,
  })
  const group = await groupAtFloor({
    group: added.newGroup,
    identity: initial.identity,
    timeFloor: Math.floor(Date.now() / 1000) + 501,
  })
  const removed = await removeLapsedLeaves({
    group: group,
    identity: identityForGroup(group),
    ...{ hubHandover: handover({ epoch: group.epoch }) },
  })
  expect(removed.removed).toEqual([added.identity.id])
  expect(removed.result).toBeDefined()
  if (removed.result == null) throw new Error('Missing removal')
  expect(readHubControllerHistory(removed.result.newGroup)).toEqual([c0.publicKey, c1.publicKey])
  expect(removed.result.newGroup.findMemberLeafIndex(added.identity.id)).toBeUndefined()
})

test('a controller-less lapse removal with a handover returns no work without changing state', async () => {
  const initial = await fixture(false)
  const added = await inviteMember({
    group: initial.group,
    creator: initial.identity,
    controlled: false,
  })
  const group = added.joined
  const before = serializeGroupState(group)

  expect(group.anchor.controller).toBeUndefined()
  expect(
    await removeLapsedLeaves({
      group: group,
      identity: identityForGroup(group),
      ...{ hubHandover: handover({ epoch: group.epoch }) },
    }),
  ).toEqual({ removed: [] })
  expect(serializeGroupState(group)).toEqual(before)
})

test.each([false, true])(
  'a controller-less proof revocation with a handover refuses without changing state: reset=%s',
  async (reset) => {
    const initial = await fixture(false)
    const added = await inviteMember({
      group: initial.group,
      creator: initial.identity,
      controlled: false,
    })
    const group = added.joined
    const { log } = await buildEpoch({ members: 1 })
    const before = serializeGroupState(group)

    expect(group.anchor.controller).toBeUndefined()
    expect(
      await revokeWithProof({
        identity: identityForGroup(group),
        group,
        log,
        hubHandover: handover({ epoch: group.epoch }),
        ...(reset ? { reset: true as const } : { deny: [initial.identity.id] }),
      }),
    ).toEqual({ status: 'not-provable', reason: 'wrong-controller' })
    expect(serializeGroupState(group)).toEqual(before)
  },
)

test('a proof revocation can append a controller handover', async () => {
  const initial = await fixture()
  const added = await inviteMember({ group: initial.group, creator: initial.identity })
  const epoch = initial.epoch
  if (epoch == null) throw new Error('Missing controller epoch')
  const revoked = await createRevoke({
    did: epoch.did,
    head: epoch.head,
    parents: await epochHeads({ did: epoch.did, log: epoch.log }),
    signer: epoch.root,
    target: added.identity.id,
  })
  const built = await revokeWithProof({
    identity: identityForGroup(added.newGroup),
    group: added.newGroup,
    log: { chain: epoch.log.chain, events: [...epoch.log.events, revoked] },
    deny: [added.identity.id],
    hubHandover: handover({ epoch: added.newGroup.epoch }),
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof commit')
  expect(readHubControllerHistory(built.result.newGroup)).toEqual([c0.publicKey, c1.publicKey])
  expect(built.result.newGroup.findMemberLeafIndex(added.identity.id)).toBeUndefined()
})

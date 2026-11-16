import type { ControllerLog } from '@kokuin/controller'
import { type OwnIdentity, randomIdentity, stringifyToken } from '@kokuin/token'
import {
  type ControllerBinding,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  decodeClientState,
  encodeClientState,
  encodeControlEnvelope,
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  ledgerEntryDigest,
  processWelcome,
  publishControllerLog,
  removeMember,
  renewLeaf,
  restoreGroup,
  revokeWithProof,
} from '@kumiai/mls'
import type {
  ControlStore,
  GroupKey,
  GroupTransaction,
  HandlerCompletion,
  PendingAppFrames,
} from '@kumiai/rpc'
import { bindDurableClock, durableClockOf } from '@kumiai/rpc'
import { createMemoryControlStore } from '@kumiai/rpc-conformance'
import {
  bytesToBase64,
  contentTypes,
  createCommit,
  decode,
  defaultProposalTypes,
  encode,
  type KeyPackage,
  mlsMessageDecoder,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'

import {
  type SimpleHandleAccessParams,
  simpleHandleAccess,
  type UnmanagedControlHandleAccess,
  type UnmanagedHandleAccess,
} from '../../src/access.js'
import {
  createGroupMLS,
  createLedgerEntrySlot,
  type GroupMLSDependencies,
  type LedgerEntrySlot,
} from '../../src/mls.js'
import { sealDeliveredEntries } from './delivered-entries.js'
import { registryHandle } from './registry-welcome.js'
import { buildMemoryCommit } from './sealed-memory-mls.js'
import { createTransactionalStore, type TransactionalStore } from './transactional-access.js'

const controls = new WeakMap<UnmanagedControlHandleAccess, ControlStore>()

export function testGroupMLSDependencies(
  access: UnmanagedControlHandleAccess,
  control: ControlStore | undefined = controls.get(access),
): GroupMLSDependencies & { access: UnmanagedControlHandleAccess } {
  if (control === undefined) throw new Error('Missing fixture control store')
  const accessClock = Reflect.get(access, durableClockOf)
  const controlClock = Reflect.get(control, durableClockOf)
  if (accessClock === undefined && controlClock !== undefined)
    bindDurableClock(controlClock, access)
  if (controlClock === undefined && accessClock !== undefined)
    bindDurableClock(accessClock, control)
  return {
    access,
    control,
    readRecoverySource: () => access.readControl(async ({ source }) => source),
  }
}

export type RealMember = {
  identity: OwnIdentity
  handle: GroupHandle
  slot: LedgerEntrySlot
}

export async function buildRealRotation(handle: GroupHandle): Promise<Uint8Array> {
  const result = await createCommit({
    context: handle.context,
    state: handle.state,
    extraProposals: [],
  })
  return encode(mlsMessageEncoder, result.commit)
}

export async function buildRealUnavailableCommit(group: RealGroup): Promise<Uint8Array> {
  const handle = group.committer.handle
  const member = group.members[0]
  if (member === undefined) throw new Error('missing receiver')
  const result = await createCommit({
    context: handle.context,
    state: {
      ...handle.state,
      unappliedProposals: {
        [bytesToBase64(new Uint8Array(32).fill(8))]: {
          proposal: {
            proposalType: defaultProposalTypes.remove,
            remove: { removed: member.handle.state.privatePath.leafIndex },
          },
          senderLeafIndex: handle.state.privatePath.leafIndex,
        },
      },
    },
    wireAsPublicMessage: true,
    authenticatedData: encodeControlEnvelope({ v: 1 }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

export async function loadLifecyclePipelineFixture() {
  return (await import(
    new URL('../../../mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
  )) as {
    managementFixture: (kind: 'root' | 'mbr' | 'membership') => Promise<{
      alice: OwnIdentity
      bob: OwnIdentity
      log: ControllerLog
      creatorBinding: ControllerBinding
      binding: (iat: number) => Promise<ControllerBinding>
      member: { did: string; add: string }
      newcomer: OwnIdentity
      deniedDID: string
      denialAliases: { long: string; short: string }
      nextLog: (op: 'log' | 'deny' | 'deny-alias' | 'remove') => Promise<ControllerLog>
      admissionBinding: (
        authority: 'effective' | 'removed' | 'unavailable' | 'foreign',
      ) => Promise<ControllerBinding>
    }>
    lowLevelExternal: (params: {
      group: GroupHandle
      identity: OwnIdentity
      binding: ControllerBinding
      resync: boolean
    }) => Promise<Uint8Array>
    rawAdd: (
      group: GroupHandle,
      identity: OwnIdentity,
      binding: ControllerBinding,
    ) => Promise<{ message: Uint8Array; bundle: { publicPackage: KeyPackage } }>
    agent(byte: number): OwnIdentity
    pipelineGroup(): Promise<{ group: GroupHandle; identity: OwnIdentity }>
    timedBinding(params: {
      identity: OwnIdentity
      iat: number
      exp: number
      parent?: string
      issuer?: OwnIdentity
    }): Promise<ControllerBinding>
    lowLevelWelcome(
      group: GroupHandle,
      identity: OwnIdentity,
      binding: ControllerBinding,
    ): Promise<{ author: GroupHandle; joined: GroupHandle }>
  }
}

export async function createRealBoundRecovery(
  makeAccess: (
    member: RealMember,
  ) => Promise<{ access: UnmanagedHandleAccess; control: ControlStore }> = async (member) => {
    const access = persistedTestAccess({
      handle: () => member.handle,
      adopt: (next) => {
        member.handle = next
      },
    })
    return { access, control: testGroupMLSDependencies(access).control }
  },
  options: {
    replaceStaleLeaf?: boolean
    mode?: 'real-mls' | 'double'
    responderMode?: 'real-mls' | 'double'
  } = {},
  bindingKind: 'root' | 'mbr' | 'membership' = 'root',
) {
  const fixture = await loadLifecyclePipelineFixture()
  const now = Math.floor(Date.now() / 1000)
  const management = await fixture.managementFixture(bindingKind)
  const { alice, bob, creatorBinding } = management
  const cached = options.replaceStaleLeaf
    ? await fixture.timedBinding({
        identity: bob,
        iat: options.replaceStaleLeaf ? now - 5 : now - 20,
        exp: now + 1000,
        ...(options.replaceStaleLeaf ? { parent: creatorBinding.capability, issuer: alice } : {}),
      })
    : await management.binding(now - 20)
  let offered = cached
  let source = (
    await createGroup({
      identity: alice,
      groupID: 'bound-conformance',
      controller: creatorBinding,
      controllerLog: management.log,
    })
  ).group
  if (options.replaceStaleLeaf) {
    const staleBundle = await createKeyPackageBundle({
      identity: bob,
      controller: await fixture.timedBinding({ identity: bob, iat: now - 10, exp: now + 1000 }),
    })
    const stale = await createInvite({ group: source, identity: alice, recipientDID: bob.id })
    source = (
      await commitInvite({
        group: source,
        keyPackage: staleBundle.publicPackage,
        invite: stale.invite,
      })
    ).newGroup
  }
  const bundle = await createKeyPackageBundle({
    identity: bob,
    controller: cached,
    controllerLog: management.log,
  })
  const { invite } = await createInvite({ group: source, identity: alice, recipientDID: bob.id })
  const added = await commitInvite({ group: source, keyPackage: bundle.publicPackage, invite })
  source = added.newGroup
  const slot = createLedgerEntrySlot()
  const group = (
    await processWelcome({
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveLedgerEntries: slot.resolve },
    })
  ).group
  const member = { identity: bob, handle: group, slot }
  const { access, control } = await makeAccess(member)
  const requester = createGroupMLS({
    identity: bob,
    ...testGroupMLSDependencies(access, control),
    entrySlot: member.slot,
    recoveryBinding: async () => offered,
  })
  let modelSource =
    options.mode === 'double'
      ? await registryHandle({ mode: 'double', handle: source, options: {} })
      : source
  const responderSlot = createLedgerEntrySlot()
  const responderMember: RealMember = {
    identity: alice,
    slot: responderSlot,
    get handle() {
      return options.responderMode === 'double' ? modelSource : source
    },
    set handle(next) {
      if (options.responderMode === 'double') modelSource = next
      else source = next
    },
  }
  const responderBackend =
    options.responderMode === undefined ? undefined : await makeAccess(responderMember)
  const responderAccess =
    responderBackend?.access ??
    testHandleAccess({
      handle: () => (options.responderMode === 'double' ? modelSource : source),
      adopt: (next) => {
        if (options.responderMode === 'double') modelSource = next
        else source = next
      },
    })
  const responder = createGroupMLS({
    identity: alice,
    ...testGroupMLSDependencies(responderAccess, responderBackend?.control),
    entrySlot: responderSlot,
  })
  return {
    requesterDID: bob.id,
    denialAliases: management.denialAliases,
    responderAccess,
    responderHandle: () => responderAccess.read((handle) => handle),
    buildRecoveryCommit: async () => {
      const native = await fixture.lowLevelExternal({
        group: source,
        identity: bob,
        binding: cached,
        resync: source.findMemberLeafIndex(bob.id) != null,
      })
      if (options.responderMode !== 'double') return { commit: native, context: {} }
      const decoded = decode(mlsMessageDecoder, native)
      if (
        decoded?.wireformat !== wireformats.mls_public_message ||
        decoded.publicMessage.content.contentType !== contentTypes.commit ||
        decoded.publicMessage.content.commit.path === undefined
      )
        throw new Error('Missing external path')
      const { commit } = await buildMemoryCommit(modelSource, {
        external: { leaf: decoded.publicMessage.content.commit.path.leafNode, identity: bob },
      })
      return { commit, context: {} }
    },
    requester,
    responder,
    ratchet: async () => {
      const current = await access.read((handle) => handle)
      await access.replace(
        (
          await renewLeaf({
            group: await bareTestHandle(options.mode === 'double' ? group : current),
            binding: cached,
          })
        ).newGroup,
      )
    },
    replaceBinding: async () => {
      offered = await management.binding(now - 10)
    },
    buildManagementCommit: async (op: 'log' | 'deny' | 'deny-alias' | 'remove') => {
      if (op === 'remove' && bindingKind !== 'root') {
        // Preserve a root-bound peer leaf so recovery reaches candidate validation after removal.
        const current = await access.read((handle) => handle)
        const renewed = await renewLeaf({
          group: await bareTestHandle(options.mode === 'double' ? group : current),
          binding: await fixture.timedBinding({
            identity: bob,
            iat: now - 10,
            exp: now + 1000,
          }),
        })
        const entries = renewed.newGroup.ledgerTokens.slice(current.ledgerTokens.length)
        let commit = renewed.commitMessage
        let sealSource = current
        if (options.mode === 'double') {
          const modelAuthor = await registryHandle({ mode: 'double', handle: group, options: {} })
          const leaf =
            renewed.newGroup.state.ratchetTree[renewed.newGroup.state.privatePath.leafIndex * 2]
          if (leaf?.nodeType !== 1) throw new Error('Missing renewed root leaf')
          commit = (await buildMemoryCommit(modelAuthor, { entries, updatedLeaf: leaf.leaf }))
            .commit
          sealSource = modelAuthor
        }
        if (options.responderMode === 'double') {
          await source.processMessage({ message: renewed.commitMessage })
        }
        const applied = await responder.processCommit({
          commit: options.responderMode === 'double' ? commit : renewed.commitMessage,
          context: {
            senderDID: bob.id,
            sealedEntries: await sealDeliveredEntries(
              options.responderMode === 'double' ? sealSource : group,
              entries,
            ),
          },
        })
        if (options.mode === 'double' && options.responderMode !== 'double') {
          await modelSource.processMessage({ message: commit })
        }
        if (!applied.advanced) throw new Error('Root-bound requester leaf was not installed')
        if (options.responderMode === 'double')
          modelSource = await responderAccess.read((handle) => handle)
        else if (options.responderMode !== undefined)
          source = await responderAccess.read((handle) => handle)
      }
      const log = await management.nextLog(op)
      const author = await bareTestHandle(source)
      const result =
        op === 'log'
          ? await publishControllerLog({ group: author, log })
          : await revokeWithProof({
              group: author,
              log,
              ...(op === 'deny' || op === 'deny-alias'
                ? { deny: [management.deniedDID] }
                : { remove: [management.member] }),
            }).then((built) => {
              if (built.status !== 'built') throw new Error(`No management commit: ${built.status}`)
              return built.result
            })
      if (result == null) throw new Error('Missing log commit')
      const entries = result.newGroup.ledgerTokens.slice(source.ledgerTokens.length)
      let commit = result.commitMessage
      let sealSource = author
      let authored = result.newGroup
      if (options.mode === 'double') {
        const after = new Set(result.newGroup.listMembers().map(({ id }) => id))
        const removes = source
          .listMembers()
          .filter(({ id }) => !after.has(id))
          .map(({ id }) => id)
        const built = await buildMemoryCommit(modelSource, { entries, removes, adopt: true })
        commit = built.commit
        sealSource = modelSource
        authored = built.next
        if (options.responderMode === undefined) modelSource = built.next
      }
      if (responderBackend !== undefined) {
        // This is the responder's own authored transition, installed through its configured backend.
        await responderAccess.replace(authored)
        if (options.responderMode === 'double')
          modelSource = await responderAccess.read((handle) => handle)
      }
      source = result.newGroup
      return {
        commit,
        entries,
        context: {
          senderDID: alice.id,
          sealedEntries: await sealDeliveredEntries(sealSource, entries),
        },
      }
    },
    buildAdmission: async (authority: 'effective' | 'removed' | 'unavailable' | 'foreign') => {
      const added = await fixture.rawAdd(
        source,
        management.newcomer,
        await management.admissionBinding(authority),
      )
      if (options.mode !== 'double')
        return { commit: added.message, context: { senderDID: alice.id } }
      const { commit } = await buildMemoryCommit(modelSource, {
        adds: [added.bundle.publicPackage],
      })
      return { commit, context: { senderDID: alice.id } }
    },
  }
}

/**
 * A real MLS group with a COMMITTER outside the member list.
 *
 * Every commit the conformance suites hand a port is authored here rather than by one of the
 * ports under test, which is what makes them all RECEIVED commits — the case `processCommit`'s
 * contract is about, and the case a double that models a commit as a value to adopt gets wrong.
 */
export type RealGroup = {
  committer: RealMember
  members: Array<RealMember>
  /** Every ledger-entry body any commit in this group names, by digest. */
  bodies: Map<string, string>
  /** Standalone host resolver backed by this group's known bodies. */
  resolveLedgerEntries: (ids: Array<string>) => Promise<Array<string>>
}

export async function createRealGroup(
  size: number,
  groupID: string,
  identities: Array<OwnIdentity> = [],
): Promise<RealGroup> {
  // Port conformance witnesses retain several epochs across successive adoptions.
  const keyRetention = { retainKeysForEpochs: 4 }
  const bodies = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = bodies.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })

  const makeSlot = (): LedgerEntrySlot => {
    const slot = createLedgerEntrySlot()
    // Installed so joining and restoring resolve; `processCommit` swaps in the commit's own
    // resolver for its duration and clears it again, which is the contract this slot exists for.
    slot.install(resolveLedgerEntries)
    return slot
  }

  const committerIdentity = randomIdentity()
  const committerSlot = makeSlot()
  const { group } = await createGroup({
    identity: committerIdentity,
    groupID,
    resolveLedgerEntries: committerSlot.resolve,
    keyRetention,
  })
  const committer: RealMember = {
    identity: committerIdentity,
    handle: group,
    slot: committerSlot,
  }

  const members: Array<RealMember> = []
  for (let index = 0; index < size; index++) {
    const identity = identities[index] ?? randomIdentity()
    const slot = makeSlot()
    const { invite } = await createInvite({
      group: committer.handle,
      identity: committerIdentity,
      recipientDID: identity.id,
      permission: 'member',
    })
    for (const token of invite.ledgerEntries) bodies.set(ledgerEntryDigest(token), token)
    const bundle = await createKeyPackageBundle({ identity })
    const added = await commitInvite({
      group: committer.handle,
      keyPackage: bundle.publicPackage,
      invite,
    })
    committer.handle = added.newGroup
    // The members already in the group walk forward over the same commit the newcomer's
    // Welcome describes, so the whole group ends at one epoch.
    for (const member of members)
      await member.handle.processMessage({ message: added.commitMessage })
    const { group: joined } = await processWelcome({
      identity,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      ratchetTree: committer.handle.state.ratchetTree,
      options: { resolveLedgerEntries: slot.resolve, keyRetention },
    })
    members.push({ identity, handle: joined, slot })
  }

  return { committer, members, bodies, resolveLedgerEntries }
}

/** A Commit the committer authors and adopts, framed at the epoch every member is still at. */
export async function buildRealCommit(
  group: RealGroup,
  options: { removes?: number } = {},
): Promise<Uint8Array> {
  group.committer.handle = await bareTestHandle(group.committer.handle)
  if (options.removes != null) {
    const member = group.members[options.removes]
    if (member == null) throw new Error(`no member at index ${options.removes}`)
    const leafIndex = group.committer.handle.findMemberLeafIndex(member.identity.id)
    if (leafIndex == null) throw new Error(`no leaf for ${member.identity.id}`)
    const removed = await removeMember({ group: group.committer.handle, leafIndex })
    group.committer.handle = removed.newGroup
    return removed.commitMessage
  }
  // A plain advance. MLS has no bare "move on" commit reachable from this surface, so the
  // committer adds a throwaway member — a commit that changes the epoch and carries entries,
  // which is also the shape a receiving port has to resolve bodies for.
  const newcomer = randomIdentity()
  const { invite } = await createInvite({
    group: group.committer.handle,
    identity: group.committer.identity,
    recipientDID: newcomer.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) group.bodies.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle({ identity: newcomer })
  const added = await commitInvite({
    group: group.committer.handle,
    keyPackage: bundle.publicPackage,
    invite,
  })
  group.committer.handle = added.newGroup
  return added.commitMessage
}

/**
 * A genuine external commit — `members[rejoining]` rejoining the group it is already in — and the
 * forgery of it a publisher holding no key can produce: the same frame with ONLY the UpdatePath
 * leaf's credential identity rewritten. The leaf's signature key is untouched, so the frame is
 * still a well-formed external commit at the same epoch whose signature no longer matches its
 * content.
 */
export async function buildRealExternalCommit(
  group: RealGroup,
  params: { rejoining: number; forgeAs: string },
): Promise<{ genuine: Uint8Array; forged: Uint8Array }> {
  const member = group.members[params.rejoining]
  if (member == null) throw new Error(`no member at index ${params.rejoining}`)
  const { groupInfo } = await exportGroupInfo({ group: group.committer.handle })
  const { commitMessage } = await joinGroupExternal({
    identity: member.identity,
    groupInfo,
    credential: member.handle.credential,
    resync: true,
  })
  return {
    genuine: commitMessage,
    forged: rewriteExternalCommitIdentity(commitMessage, params.forgeAs),
  }
}

function rewriteExternalCommitIdentity(commit: Uint8Array, did: string): Uint8Array {
  const decoded = decode(mlsMessageDecoder, commit)
  if (decoded == null || decoded.wireformat !== wireformats.mls_public_message) {
    throw new Error('not a public message')
  }
  const content = decoded.publicMessage.content as unknown as {
    commit: { path: { leafNode: { credential: { identity: Uint8Array } } } }
  }
  const path = content.commit.path
  return encode(mlsMessageEncoder, {
    ...decoded,
    publicMessage: {
      ...decoded.publicMessage,
      content: {
        ...content,
        commit: {
          ...content.commit,
          path: {
            ...path,
            leafNode: {
              ...path.leafNode,
              credential: {
                ...path.leafNode.credential,
                identity: new TextEncoder().encode(JSON.stringify({ id: did })),
              },
            },
          },
        },
      },
    },
  } as never)
}

/** Seal a signed payload without the port's author-side shape guard. */
export async function sealRealRecoveryVerdict(
  member: RealMember,
  request: Uint8Array,
  verdict: Record<string, unknown>,
): Promise<Uint8Array> {
  const { sealToRequest } = await import(
    new URL('../../../mls/src/recovery.ts', import.meta.url).href
  )
  const token = await member.identity.signToken({
    payload: { ...verdict, type: 'kumiai.recovery-verdict' },
    embedLongForm: true,
  })
  return await sealToRequest({
    kind: {
      hpkeInfo: new TextEncoder().encode('kumiai/mls/recovery-verdict/v1'),
      aadDomain: new TextEncoder().encode('kumiai/mls/recovery-verdict-aad/v1'),
      version: 1,
      fail: (_reason: unknown, message: string) => new Error(message),
    },
    group: member.handle,
    request: new TextDecoder().decode(request),
    plaintext: new TextEncoder().encode(stringifyToken(token)),
    requireMember: false,
  })
}

export function persistedTestAccess(
  params: Pick<Parameters<typeof simpleHandleAccess>[0], 'handle' | 'adopt'>,
  store: TransactionalStore = createTransactionalStore(params.handle()),
): UnmanagedHandleAccess {
  const access = simpleHandleAccess({
    key: { groupID: params.handle().groupID, incarnation: 1 },
    ...params,
    stateVersion: () => store.snapshot().revision,
    persist: (handle, write, context) =>
      store.save(
        store.snapshot().revision,
        encodeClientState(handle.state),
        handle.ledgerTokens,
        undefined,
        write,
        context.fence,
        context.appDrainTransition,
      ),
  })
  controls.set(access, store.control)
  return bindDurableClock(Reflect.get(store, durableClockOf), access)
}

export function testHandleAccess(
  params: Omit<SimpleHandleAccessParams, 'stateVersion' | 'key'> & {
    key?: SimpleHandleAccessParams['key']
    stateVersion?: SimpleHandleAccessParams['stateVersion']
  },
): UnmanagedHandleAccess {
  let version = 0
  let state = params.handle().state
  const access = simpleHandleAccess({
    key: { groupID: params.handle().groupID, incarnation: 1 },
    ...params,
    stateVersion:
      params.stateVersion ??
      (() => {
        const current = params.handle().state
        if (params.persist == null && current !== state) {
          state = current
          version += 1
        }
        return version
      }),
    persist:
      params.persist == null
        ? undefined
        : async (handle, write, context) => {
            await params.persist?.(handle, write, context)
            version += 1
          },
  })
  controls.set(
    access,
    createMemoryControlStore(params.key ?? { groupID: params.handle().groupID, incarnation: 1 }),
  )
  return access
}

/** Bare test authors restore raw keys independently of the access under test. */
export async function bareTestHandle(handle: GroupHandle): Promise<GroupHandle> {
  const state = decodeClientState(encodeClientState(handle.state))
  if (state === undefined) throw new Error('Invalid test state')
  return restoreGroup({
    state,
    credential: handle.credential,
    ledgerEntries: handle.ledgerTokens,
    options: {
      cryptoProvider: { getCiphersuiteImpl: async () => handle.context.cipherSuite },
      keyRetention: handle.context.clientConfig?.keyRetentionConfig,
      commitPolicy: handle.commitPolicy,
      resolveLedgerEntries: handle.resolveLedgerEntries,
      onLedgerEntries: handle.onLedgerEntries,
    },
  })
}

export function createTestCompletion(
  key: GroupKey,
  pending?: PendingAppFrames,
): HandlerCompletion<GroupTransaction> {
  const completion: HandlerCompletion<GroupTransaction> = {
    key,
    async complete(ids) {
      if (pending === undefined && ids.length !== 0) throw new Error('No pending frame store')
      for (const id of ids) await pending?.complete(id)
    },
    async transact() {
      throw new Error('Transactional completion requires a persistence fixture')
    },
  }
  const clock = pending === undefined ? undefined : Reflect.get(pending, durableClockOf)
  return clock === undefined ? completion : bindDurableClock(clock, completion)
}

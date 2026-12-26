import type { MultiKeyIdentity } from '@kokuin/token'
import type { HubKeyPair } from '@kumiai/hub-chain'
import {
  type ControllerBinding,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  type HubAnchorKeys,
  processWelcome,
  publishControllerLog,
  renewLeaf,
  revokeWithProof,
} from '@kumiai/mls'
import { boundAuthor, independentPeer, type RealMember } from '@kumiai/mls-rpc-testing'

import { type HandleAccess, simpleHandleAccess } from '../../src/access.js'
import { guardedReplace } from '../../src/index.js'
import {
  createGroupMLS,
  createGroupMLSWithKeySource,
  createLedgerEntrySlot,
} from '../../src/mls.js'
import type { RecoveryPolicy } from '../../src/recovery-policy.js'
import { bindingTokens, fixtureOptions, fixtureToken } from './capability-tokens.js'
import * as fixture from './controller.js'
import { fixtureResolveControllerChain } from './controller-head.js'
import { withoutRecoveryDelegate } from './recovery-request.js'

export type CreateRealBoundRecoveryParams<TScope = unknown> = {
  recoveryPolicy?: RecoveryPolicy<TScope>
  hub?: HubAnchorKeys
  recoveryDelegateKey?: () => HubKeyPair
  makeAccess?: (member: RealMember) => Promise<HandleAccess<TScope>>
  options?: { replaceStaleLeaf?: boolean }
  bindingKind?: 'root' | 'mbr' | 'membership'
}

export async function createRealBoundRecovery<TScope = unknown>({
  hub,
  recoveryPolicy,
  recoveryDelegateKey,
  makeAccess = async (member) => ({
    ...simpleHandleAccess({
      handle: () => member.handle,
      adopt: (next) => {
        member.handle = next
      },
    }),
    withPrecondition: undefined,
  }),
  options = {},
  bindingKind = 'root',
}: CreateRealBoundRecoveryParams<TScope>) {
  const now = Math.floor(Date.now() / 1000)
  const management = await fixture.managementFixture(bindingKind)
  const { alice, bob, creatorBinding } = management
  const cached = options.replaceStaleLeaf
    ? await fixture.timedBinding({
        identity: bob,
        iat: options.replaceStaleLeaf ? now - 5 : now - 20,
        exp: now + 1000,
        ...(options.replaceStaleLeaf
          ? { parent: fixtureToken(creatorBinding.capabilityDigest), issuer: alice }
          : {}),
      })
    : await management.binding(now - 20)
  let offered = cached
  let source = (
    await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'bound-conformance',
        hub,
        controller: creatorBinding,
        controllerLog: management.log,
      }),
    )
  ).group
  if (options.replaceStaleLeaf) {
    const staleBundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: bob,
        controller: await fixture.timedBinding({ identity: bob, iat: now - 10, exp: now + 1000 }),
      }),
    )
    const stale = await createInvite({ group: source, identity: alice, recipientDID: bob.id })
    source = (
      await commitInvite({
        identity: alice,
        now: Date.now,
        group: source,
        keyPackage: staleBundle.publicPackage,
        invite: stale.invite,
      })
    ).newGroup
  }
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bob,
      controller: cached,
      controllerLog: management.log,
    }),
  )
  const { invite } = await createInvite({ group: source, identity: alice, recipientDID: bob.id })
  const added = await commitInvite({
    identity: alice,
    now: Date.now,
    group: source,
    keyPackage: bundle.publicPackage,
    invite,
  })
  source = added.newGroup
  const slot = createLedgerEntrySlot()
  const group = (
    await processWelcome({
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: slot.resolve,
      },
    })
  ).group
  const member = { identity: bob, handle: group, slot }
  const access = await makeAccess(member)
  const requester = createGroupMLSWithKeySource({
    keySource: recoveryDelegateKey,
    params: {
      identity: bob,
      recoveryPolicy,
      access,
      entrySlot: member.slot,
      recoveryBinding: async () => ({ binding: offered, capabilityTokens: bindingTokens(offered) }),
    },
  })
  const responder = createGroupMLS({
    identity: alice,
    access: simpleHandleAccess({
      handle: () => source,
      adopt: (next) => {
        source = next
      },
    }),
    entrySlot: createLedgerEntrySlot(),
  })
  return {
    withoutDelegate: (request: Uint8Array) => withoutRecoveryDelegate(request, bob),
    requesterDID: bob.id,
    denialAliases: management.denialAliases,
    buildRecoveryCommit: async () => ({
      commit: await independentExternalCommit({
        group: source,
        identity: bob,
        binding: cached,
        resync: source.findMemberLeafIndex(bob.id) != null,
      }),
      context: {},
    }),
    requester,
    responder,
    ratchet: async () => {
      const current = await access.read((handle) => handle)
      await guardedReplace({
        access,
        next: (
          await renewLeaf(
            fixtureOptions({ identity: bob, now: Date.now, group: current, binding: cached }),
          )
        ).newGroup,
      })
    },
    replaceBinding: async () => {
      offered = await management.binding(now - 10)
    },
    buildManagementCommit: async (op: 'log' | 'deny' | 'deny-alias' | 'remove') => {
      if (op === 'remove' && bindingKind !== 'root') {
        const current = await access.read((handle) => handle)
        const renewed = await renewLeaf(
          fixtureOptions({
            identity: bob,
            now: Date.now,
            group: current,
            binding: await fixture.timedBinding({
              identity: bob,
              iat: now - 10,
              exp: now + 1000,
            }),
          }),
        )
        const entries = renewed.newGroup.ledgerTokens.slice(current.ledgerTokens.length)
        const applied = await responder.processCommit({
          commit: renewed.commitMessage,
          context: {
            senderDID: bob.id,
            resolveLedgerEntries: async () => entries,
            resolveCarriedTokens: async () => renewed.carriedTokens,
          },
        })
        if (!applied.advanced) throw new Error('Root-bound requester leaf was not installed')
      }
      const log = await management.nextLog(op)
      const result =
        op === 'log'
          ? await publishControllerLog({ identity: alice, group: source, log })
          : await revokeWithProof({
              identity: alice,
              group: source,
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
      source = result.newGroup
      return {
        commit: result.commitMessage,
        entries,
        context: {
          senderDID: alice.id,
          resolveLedgerEntries: async () => entries,
        },
      }
    },
  }
}

export async function createRealBoundAdmission(
  makeAccess: (member: RealMember) => Promise<HandleAccess> = async (member) =>
    simpleHandleAccess({
      handle: () => member.handle,
      adopt: (next) => {
        member.handle = next
      },
    }),
  bindingKind: 'root' | 'mbr' | 'membership' = 'root',
) {
  const now = Math.floor(Date.now() / 1000)
  const management = await fixture.managementFixture(bindingKind)
  const { alice, bob, creatorBinding } = management
  const cached = await management.binding(now - 20)
  const source = await boundAuthor(
    fixtureOptions({
      identity: alice,
      binding: creatorBinding,
      groupID: 'bound-conformance',
      log: management.log,
    }),
  )
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bob,
      controller: cached,
      controllerLog: management.log,
    }),
  )
  const added = await source.add(bundle.publicPackage)
  if (added.welcome == null) throw new Error('Missing Welcome')
  const invite = {
    groupID: 'bound-conformance',
    inviterID: alice.id,
    recipientDID: bob.id,
    ledgerEntries: source.tokens,
  }
  const slot = createLedgerEntrySlot()
  const group = (
    await processWelcome({
      identity: bob,
      invite,
      welcome: added.welcome,
      keyPackageBundle: bundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: slot.resolve,
      },
    })
  ).group
  const member = { identity: bob, handle: group, slot }
  const access = await makeAccess(member)
  const requester = createGroupMLS({
    identity: bob,
    access,
    entrySlot: member.slot,
    recoveryBinding: async () => ({ binding: cached, capabilityTokens: bindingTokens(cached) }),
  })
  return {
    requesterDID: bob.id,
    denialAliases: management.denialAliases,
    requester,
    responder: { sealGroupInfo: source.sealGroupInfo },
    buildManagementCommit: async (op: 'log' | 'deny' | 'deny-alias' | 'remove') => {
      const result = await source.management(await management.nextLog(op), op)
      const entries = result.entries
      return {
        commit: result.message,
        entries,
        context: {
          senderDID: alice.id,
          resolveLedgerEntries: async () => entries,
        },
      }
    },
    buildAdmission: async (authority: 'effective' | 'removed' | 'unavailable' | 'foreign') => {
      const newcomer = await independentPeer(
        fixtureOptions({
          identity: management.newcomer,
          controller: await management.admissionBinding(authority),
        }),
      )
      return {
        commit: (await source.add(newcomer.bundle.publicPackage, false)).message,
        context: { senderDID: alice.id },
      }
    },
  }
}

async function independentExternalCommit(params: {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding: ControllerBinding
  resync: boolean
}): Promise<Uint8Array> {
  const peer = await independentPeer(
    fixtureOptions({ identity: params.identity, controller: params.binding }),
  )
  const { groupInfo } = await exportGroupInfo({ group: params.group })
  return await peer.external(groupInfo, params.resync)
}

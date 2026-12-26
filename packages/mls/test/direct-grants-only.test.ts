import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { asControllerLog } from '../src/controller-log.js'
import { validateMemberCredential } from '../src/credential.js'
import { type JudgingContext, verifyLeafCredential } from '../src/engine/authentication.js'
import { makeEngineCredential } from '../src/engine/credential.js'
import { joinEngineExternal } from '../src/engine/join.js'
import { type NativeState, nativeContext } from '../src/engine/native-state.js'
import { commitInvite, commitLedgerEntries, createInvite } from '../src/group-commit.js'
import { resolveMLSContext } from '../src/group-context.js'
import { createGroup } from '../src/group-create.js'
import { createKeyPackageBundle } from '../src/group-credential.js'
import type { GroupHandle } from '../src/group-handle.js'
import { exportGroupInfo } from '../src/group-info.js'
import { renewLeaf } from '../src/group-lifecycle.js'
import { joinGroupExternal } from '../src/group-welcome.js'
import { signLedgerEntry } from '../src/ledger.js'
import { assertRecoveryBinding, validateWelcomeTree } from '../src/lifecycle.js'
import { recoverySignerEligible } from '../src/recovery-verdict.js'
import { fixtureLookup, fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { type DelegatedMember, delegatedMember } from './fixtures/delegated-member.js'
import {
  engineContext,
  engineState,
  reconstructGroup,
  restoreFromState,
} from './fixtures/engine.js'
import {
  agent,
  inception,
  lowLevelWelcome,
  managementFixture,
  pipelineGroup,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

const REFUSED = { name: 'LeafBindingError', detail: 'chain-depth' }

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
})
afterEach(() => vi.restoreAllMocks())

type SettledParams = { isRefused: boolean; run: Promise<unknown> }

async function expectVerdict({ isRefused, run }: SettledParams): Promise<void> {
  if (isRefused) await expect(run).rejects.toMatchObject(REFUSED)
  else await expect(run).resolves.not.toThrow()
}

type HoldingGroup = { group: GroupHandle; holder: DelegatedMember }

async function groupHoldingDelegatedLeaf(directGrantsOnly?: true): Promise<HoldingGroup> {
  const { group } = await pipelineGroup({ directGrantsOnly })
  const holder = await delegatedMember()
  const { author } = await lowLevelWelcome({ group, ...holder })
  return {
    group: await reconstructGroup({ group: author, state: engineState(author) as NativeState }),
    holder,
  }
}

describe.each([{ directGrantsOnly: true as const }, { directGrantsOnly: undefined }])(
  'groups with directGrantsOnly $directGrantsOnly judge',
  ({ directGrantsOnly }) => {
    const isRefused = directGrantsOnly === true

    test('a creator with a delegated grant', async () => {
      const { identity, binding } = await delegatedMember(41)
      await expectVerdict({
        isRefused,
        run: createGroup(
          fixtureOptions({
            now: Date.now,
            identity,
            groupID: 'direct-creator',
            controller: binding,
            controllerLog: asControllerLog([inception]),
            directGrantsOnly,
          }),
        ),
      })
    })

    test('an invited key package with a delegated grant', async () => {
      const { group, identity } = await pipelineGroup({ directGrantsOnly })
      const recipient = await delegatedMember()
      const bundle = await createKeyPackageBundle(
        fixtureOptions({
          now: Date.now,
          identity: recipient.identity,
          controller: recipient.binding,
        }),
      )
      const { invite } = await createInvite({
        group,
        identity,
        recipientDID: recipient.identity.id,
      })
      const epoch = group.epoch
      await expectVerdict({
        isRefused,
        run: commitInvite({
          group,
          identity,
          invite,
          keyPackage: bundle.publicPackage,
          now: Date.now,
        }),
      })
      expect(group.epoch).toBe(epoch)
    })

    test('a renewal to a delegated grant', async () => {
      const { group, identity } = await pipelineGroup({ directGrantsOnly })
      const { binding, capabilityTokens } = await delegatedMember(41, 140)
      await expectVerdict({
        isRefused,
        run: renewLeaf({ group, identity, binding, capabilityTokens, now: Date.now }),
      })
    })

    test('a recovery binding with a delegated grant', async () => {
      const { group, identity } = await pipelineGroup({ directGrantsOnly })
      const { binding, capabilityTokens } = await delegatedMember(41, 140)
      await expectVerdict({
        isRefused,
        run: assertRecoveryBinding({
          group,
          identity,
          controller: binding,
          capabilityTokens,
          now: Date.now,
        }),
      })
    })

    test.each([
      { name: 'the engine', join: joinEngineExternal },
      { name: 'the public join', join: joinGroupExternal },
    ])('an external rejoin into a tree with a delegated grant, through $name', async ({ join }) => {
      const { group } = await groupHoldingDelegatedLeaf(directGrantsOnly)
      const { groupInfo } = await exportGroupInfo({ group })
      const identity = await agent(41)
      const controller = await timedBinding({ identity, iat: 120, exp: 220 })
      await expectVerdict({
        isRefused,
        run: join(
          fixtureOptions({
            now: Date.now,
            identity,
            groupInfo,
            options: fixtureOptions({ controller }),
            credential: { id: identity.id, groupID: group.groupID },
            resync: true as const,
            ledgerEntries: group.ledgerTokens,
            controller,
          }),
        ),
      })
    })

    test('the structural stage of a tree with a delegated grant', async () => {
      const { group } = await groupHoldingDelegatedLeaf(directGrantsOnly)
      await expectVerdict({
        isRefused,
        run: validateWelcomeTree(group, {
          registry: group.registry,
          stage: 'structural',
          mode: 'rejudge',
        }),
      })
    })

    test('a leaf that an unrelated commit leaves in the tree', async () => {
      const { group } = await groupHoldingDelegatedLeaf(directGrantsOnly)
      const identity = await agent(41)
      const token = await signLedgerEntry({
        identity,
        entry: { type: 'app.note', groupID: group.groupID, subject: identity.id, value: 1 },
      })
      await expectVerdict({
        isRefused,
        run: commitLedgerEntries({ group, identity, tokens: [token] }),
      })
    })

    test.each(['structural', 'full'] as const)(
      'a leaf in the %s stage of every mode',
      async (stage) => {
        const { group, holder } = await groupHoldingDelegatedLeaf()
        for (const mode of ['admit', 'retain', 'rejudge'] satisfies Array<JudgingContext['mode']>)
          await expectVerdict({
            isRefused,
            run: verifyLeafCredential({
              credential: makeEngineCredential({
                identity: holder.identity,
                controller: holder.binding,
              }),
              signaturePublicKey: holder.identity.writeKey.publicKey,
              deps: {
                resolveControllerChain: fixtureResolveControllerChain,
                tokens: fixtureLookup,
                judging: () => ({ registry: group.registry, stage, mode }),
                directGrantsOnly: () => isRefused,
              },
            }),
          })
      },
    )

    test('a recovery signer with a delegated grant', async () => {
      const { group, holder } = await groupHoldingDelegatedLeaf(directGrantsOnly)
      expect(
        await recoverySignerEligible({
          group,
          registry: group.registry,
          signer: holder.identity.id,
          now: Date.now,
        }),
      ).toBe(!isRefused)
    })

    test('a member credential with a delegated grant', async () => {
      const { identity, binding, capabilityTokens } = await delegatedMember()
      const credential = makeEngineCredential({ identity, controller: binding })
      if (!('identity' in credential)) throw new Error('Expected a basic credential')
      expect(
        await validateMemberCredential({
          identity: credential.identity as Uint8Array,
          signaturePublicKey: identity.writeKey.publicKey,
          tokens: capabilityTokens,
          resolveControllerChain: fixtureResolveControllerChain,
          directGrantsOnly: () => isRefused,
        }),
      ).toBe(!isRefused)
    })

    test('a credential through the context of an anchor and of a handle', async () => {
      const { group } = await pipelineGroup({ directGrantsOnly })
      const { identity, binding, capabilityTokens } = await delegatedMember()
      const credential = makeEngineCredential({ identity, controller: binding })
      const key = identity.writeKey.publicKey
      const resolved = nativeContext(
        await resolveMLSContext(
          { resolveControllerChain: fixtureResolveControllerChain, capabilityTokens },
          group.anchor,
        ),
      )
      const restored = await restoreFromState({
        state: engineState(group),
        credential: group.credential,
        ledgerEntries: group.ledgerTokens,
      })
      for (const { authService } of [resolved, engineContext(restored)]) {
        const run = authService.validateCredentialBatch([[{ credential, signaturePublicKey: key }]])
        if (isRefused) await expect(run).rejects.toMatchObject(REFUSED)
        else expect(await run).toEqual({ kind: 'ok' })
      }
    })
  },
)

test('a leaf capability that cannot be resolved is refused in every stage and mode', async () => {
  const { group } = await pipelineGroup()
  const { identity, binding } = await delegatedMember()
  for (const stage of ['structural', 'full'] as const)
    for (const mode of ['admit', 'retain', 'rejudge'] as const)
      await expect(
        verifyLeafCredential({
          credential: makeEngineCredential({ identity, controller: binding }),
          signaturePublicKey: identity.writeKey.publicKey,
          deps: {
            resolveControllerChain: fixtureResolveControllerChain,
            tokens: () => ({ held: new Map(), carried: new Map() }),
            judging: () => ({ registry: group.registry, stage, mode }),
            directGrantsOnly: () => true,
          },
        }),
      ).rejects.toMatchObject({ detail: 'capability-missing' })
})

test.each(['root', 'mbr', 'membership'] as const)(
  'grants of the controller, of a management device and memberships stay valid: %s',
  async (kind) => {
    vi.restoreAllMocks()
    const now = Math.floor(Date.now() / 1000)
    const f = await managementFixture(kind)
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: f.alice,
        groupID: 'direct-kinds',
        controller: f.creatorBinding,
        controllerLog: f.log,
        directGrantsOnly: true,
      }),
    )
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: f.bob,
        controller: await f.binding(now - 20),
        controllerLog: f.log,
      }),
    )
    const { invite } = await createInvite({ group, identity: f.alice, recipientDID: f.bob.id })
    const added = await commitInvite({
      group,
      identity: f.alice,
      invite,
      keyPackage: bundle.publicPackage,
      now: Date.now,
    })
    expect(added.newGroup.listMembers()).toHaveLength(2)
  },
)

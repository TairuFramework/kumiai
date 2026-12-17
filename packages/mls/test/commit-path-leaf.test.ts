import type { MultiKeyIdentity } from '@kokuin/token'
import type * as Mls from 'ts-mls'
import { defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import { asControllerLog } from '../src/controller-log.js'
import { nativeState } from '../src/engine/native-state.js'
import { commitWithEntries } from '../src/group-commit.js'
import { createGroup } from '../src/group-create.js'
import { renewLeaf, revokeWithProof } from '../src/group-lifecycle.js'
import { fixtureCarriedTokens, fixtureOptions, fixtureToken } from './fixtures/capability-tokens.js'
import { revokeChain } from './fixtures/controller-chain.js'
import { identityForGroup } from './fixtures/device.js'
import { commitProposals } from './fixtures/engine.js'
import { controllerSeed } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  controllerID,
  inception,
  lowLevelExternal,
  lowLevelWelcome,
  rawBundle,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

const authenticationBatch = vi.hoisted(() => ({ omitOldCredential: false }))

vi.mock('ts-mls', async (importOriginal) => {
  const actual = await importOriginal<typeof Mls>()
  return {
    ...actual,
    createCommit: async (params: Parameters<typeof actual.createCommit>[0]) => {
      if (authenticationBatch.omitOldCredential) {
        const node = params.state.ratchetTree[params.state.privatePath.leafIndex * 2]
        if (node?.nodeType !== actual.nodeTypes.leaf) throw new Error('Missing committer leaf')
        await params.context.authService.validateCredentialBatch([
          [{ credential: node.leaf.credential, signaturePublicKey: node.leaf.signaturePublicKey }],
        ])
      }
      return actual.createCommit(params)
    },
  }
})

async function fixture() {
  const now = Math.floor(Date.now() / 1000)
  const publisher = await agent(41)
  const issuer = await agent(51)
  const child = await agent(61)
  const tokens = new Map<string, string>()
  const binding = (identity: MultiKeyIdentity) =>
    timedBinding({ identity, iat: now - 20, exp: now + 1000 })
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: publisher,
      groupID: 'commit-path-leaf',
      controller: await binding(publisher),
      controllerLog: asControllerLog([inception]),
      commitPolicy: () => 'accept',
      resolveLedgerEntries: async (ids) =>
        ids.map((id) => {
          const token = tokens.get(id)
          if (token == null) throw new Error('Missing ledger token')
          return token
        }),
    }),
  )
  const parent = fixtureToken((await binding(issuer)).capabilityDigest)
  const childBinding = (iat = now - 10) =>
    timedBinding({
      identity: child,
      iat,
      exp: now + 1000,
      issuer,
      parent,
    })
  const joined = await lowLevelWelcome({ group, identity: child, binding: await childBinding() })
  const deny = async (subject: string) => {
    const event = await revokeChain({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      chain: [inception],
      subject,
    })
    const built = await revokeWithProof({
      identity: identityForGroup(joined.author),
      group: joined.author,
      deny: [subject],
      log: asControllerLog([inception, event]),
    })
    if (built.status !== 'built') throw new Error('Missing revocation')
    for (const entry of built.result.newGroup.ledger) tokens.set(entry.entryID, entry.token)
    return built.result
  }
  return { ...joined, child, childBinding, issuer, deny }
}

for (const direction of ['process', 'create'] as const) {
  describe(direction, () => {
    test(
      direction === 'process'
        ? 'a committer with a denied issuer keeps its unchanged path leaf'
        : 'an unchanged evidenced committer builds after its issuer is denied',
      async () => {
        const f = await fixture()
        const revoked = await f.deny(f.issuer.id)
        await f.joined.processMessage({
          resolveCarriedTokens: async () => revoked.carriedTokens,
          message: revoked.commitMessage,
        })
        const committed = await commitWithEntries({
          identity: identityForGroup(f.joined),
          group: f.joined,
          proposals: [],
          enacted: [],
          requireAdmin: false,
        })
        expect(nativeState(nativeState(committed.state)).groupContext.epoch).toBe(
          f.joined.epoch + 1n,
        )
        if (direction === 'process') {
          await revoked.newGroup.processMessage({
            resolveCarriedTokens: async () => fixtureCarriedTokens(committed.commit),
            message: committed.commit,
          })
          expect(revoked.newGroup.epoch).toBe(
            nativeState(nativeState(committed.state)).groupContext.epoch,
          )
        }
      },
    )

    test(
      direction === 'process'
        ? 'a changed path leaf from a denied issuer is rejected'
        : 'renewal rejects a changed credential from a denied issuer',
      async () => {
        const f = await fixture()
        const revoked = await f.deny(f.issuer.id)
        await f.joined.processMessage({
          resolveCarriedTokens: async () => revoked.carriedTokens,
          message: revoked.commitMessage,
        })
        const binding = await f.childBinding(Math.floor(Date.now() / 1000) - 5)
        if (direction === 'create') {
          await expect(
            renewLeaf(
              fixtureOptions({
                identity: identityForGroup(f.joined),
                now: Date.now,
                group: f.joined,
                binding,
              }),
            ),
          ).rejects.toMatchObject({
            reason: 'denied-issuer',
          })
        } else {
          const commit = await rawCommit({ group: f.joined, binding })
          await expect(
            revoked.newGroup.processMessage({
              resolveCarriedTokens: async () =>
                fixtureCarriedTokens(encode(mlsMessageEncoder, commit.commit)),
              message: encode(mlsMessageEncoder, commit.commit),
            }),
          ).rejects.toMatchObject({ reason: 'binding', cause: { reason: 'denied-issuer' } })
        }
      },
    )

    test(
      direction === 'process'
        ? 'an inline Add of a device denied in the same commit is rejected'
        : 'a revoke proof refuses an inline Add outside its effects',
      async () => {
        const f = await fixture()
        const newcomer = await agent(81)
        const revoked = await f.deny(newcomer.id)
        const bundle = await rawBundle({
          group: f.author,
          identity: newcomer,
          binding: await timedBinding({
            identity: newcomer,
            iat: Math.floor(Date.now() / 1000) - 10,
            exp: Math.floor(Date.now() / 1000) + 1000,
          }),
        })
        const proposals = [
          { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
        ]
        const tokens = revoked.newGroup.ledgerTokens.slice(f.author.ledgerTokens.length)
        if (direction === 'create') {
          await expect(
            commitWithEntries({
              identity: identityForGroup(f.author),
              ratchetTreeExtension: true,
              now: Date.now,
              group: f.author,
              proposals: commitProposals(proposals),
              enacted: tokens,
              requireAdmin: false,
            }),
          ).rejects.toMatchObject({ message: 'Invalid revoke proof: effects-mismatch' })
        } else {
          const commit = await rawCommit({ group: f.author, proposals, tokens })
          await expect(
            f.joined.processMessage({
              resolveCarriedTokens: async () =>
                fixtureCarriedTokens(encode(mlsMessageEncoder, commit.commit)),
              message: encode(mlsMessageEncoder, commit.commit),
            }),
          ).rejects.toMatchObject({ name: 'CommitRejectedError', cause: { reason: 'denied-id' } })
        }
      },
    )
  })
}

test('external resync does not retain a credential whose issuer is denied', async () => {
  const f = await fixture()
  const revoked = await f.deny(f.issuer.id)
  const message = await lowLevelExternal({
    group: revoked.newGroup,
    identity: f.child,
    binding: await f.childBinding(),
  })
  await expect(revoked.newGroup.processMessage({ message })).rejects.toMatchObject({
    name: 'CommitRejectedError',
    cause: { reason: 'denied-issuer' },
  })
})

test('create refuses an inline Add whose device was already denied', async () => {
  const f = await fixture()
  const newcomer = await agent(81)
  const revoked = await f.deny(newcomer.id)
  const bundle = await rawBundle({
    group: revoked.newGroup,
    identity: newcomer,
    binding: await timedBinding({
      identity: newcomer,
      iat: Math.floor(Date.now() / 1000) - 10,
      exp: Math.floor(Date.now() / 1000) + 1000,
    }),
  })
  await expect(
    commitWithEntries({
      identity: identityForGroup(revoked.newGroup),
      ratchetTreeExtension: true,
      now: Date.now,
      group: revoked.newGroup,
      proposals: commitProposals([
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
      ]),
      enacted: [],
      requireAdmin: false,
    }),
  ).rejects.toMatchObject({ reason: 'denied-id' })
})

test('a credential without prior authentication evidence must pass admission', async () => {
  const f = await fixture()
  const revoked = await f.deny(f.issuer.id)
  await f.joined.processMessage({
    resolveCarriedTokens: async () => revoked.carriedTokens,
    message: revoked.commitMessage,
  })
  authenticationBatch.omitOldCredential = true
  try {
    await expect(
      commitWithEntries({
        identity: identityForGroup(f.joined),
        group: f.joined,
        proposals: [],
        enacted: [],
        requireAdmin: false,
      }),
    ).rejects.toMatchObject({ reason: 'denied-issuer' })
  } finally {
    authenticationBatch.omitOldCredential = false
  }
})

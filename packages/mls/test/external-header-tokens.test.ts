import {
  createGroupInfoWithExternalPubAndRatchetTree,
  decode,
  encode,
  generateKeyPackageWithKey,
  mlsMessageDecoder,
  mlsMessageEncoder,
  joinGroupExternal as nativeJoinGroupExternal,
  wireformats,
} from 'ts-mls'
import { expect, test, vi } from 'vitest'

import { controlCapabilities } from '../src/anchor.js'
import { makeEngineCredential } from '../src/engine/credential.js'
import { nativeContext } from '../src/engine/native-state.js'
import { encodeControlEnvelope } from '../src/envelope.js'
import { commitInvite, createInvite } from '../src/group-commit.js'
import { resolveMLSContext } from '../src/group-context.js'
import { createKeyPackageBundle } from '../src/group-credential.js'
import type { GroupHandle } from '../src/group-handle.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import type { DelegatedMember } from './fixtures/delegated-member.js'
import { delegatedMember } from './fixtures/delegated-member.js'
import { identityForGroup } from './fixtures/device.js'
import { engineState } from './fixtures/engine.js'
import { agent, pipelineGroup } from './fixtures/lifecycle-pipeline.js'

type ExternalFixture = {
  group: GroupHandle
  original: DelegatedMember
  replacement: DelegatedMember
}

async function externalFixture(): Promise<ExternalFixture> {
  const { group } = await pipelineGroup()
  const original = await delegatedMember(61, 100)
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: original.identity,
    controller: original.binding,
    capabilityTokens: original.capabilityTokens,
  })
  const { invite } = await createInvite({
    group,
    identity: await agent(41),
    recipientDID: original.identity.id,
  })
  const added = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  return { group: added.newGroup, original, replacement: await delegatedMember(61, 140) }
}

async function externalCommit(f: ExternalFixture, tokens: Array<string>): Promise<Uint8Array> {
  const context = nativeContext(
    await resolveMLSContext({
      resolveControllerChain: fixtureResolveControllerChain,
      capabilityTokens: [...f.group.capabilityTokens.values(), ...f.replacement.capabilityTokens],
    }),
  )
  const { identity, binding } = f.replacement
  const keys = await generateKeyPackageWithKey({
    cipherSuite: context.cipherSuite,
    signatureKeyPair: {
      signKey: identity.writeKey.privateKey,
      publicKey: identity.writeKey.publicKey,
    },
    credential: makeEngineCredential({ identity, controller: binding }),
    capabilities: controlCapabilities(),
  })
  const groupInfo = await createGroupInfoWithExternalPubAndRatchetTree(
    engineState(f.group),
    [],
    context.cipherSuite,
  )
  const joined = await nativeJoinGroupExternal({
    context,
    groupInfo,
    keyPackage: keys.publicPackage,
    privateKeys: keys.privatePackage,
    resync: true,
    authenticatedData: encodeControlEnvelope({ v: 1, tokens }),
  })
  return encode(mlsMessageEncoder, joined.commit)
}

test('a valid fresh external replacement authenticates its header from the signed token closure', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
  try {
    const f = await externalFixture()
    const commit = await externalCommit(f, f.replacement.capabilityTokens)
    const held = f.group.capabilityTokens
    const history = f.group.capabilityTokenHistory
    const receiver = f.group.clone()
    await receiver.processMessage({ message: commit })
    expect(receiver.epoch).toBe(f.group.epoch + 1n)
    expect(await f.group.readCommitHeader(commit)).toMatchObject({
      epoch: f.group.epoch,
      external: true,
      committerDID: f.replacement.identity.id,
    })
    expect(f.group.capabilityTokens).toEqual(held)
    expect(f.group.capabilityTokenHistory).toEqual(history)
  } finally {
    vi.useRealTimers()
  }
})

test.each(['tampered', 'uncited', 'replaced', 'forged'] as const)(
  '%s external tokens or signatures never authenticate the header or mutate held tokens',
  async (kind) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(150_000)
    try {
      const f = await externalFixture()
      const extra = await delegatedMember(81, 140)
      const tokens =
        kind === 'tampered'
          ? f.replacement.capabilityTokens.map((token) => `${token}x`)
          : kind === 'uncited'
            ? [...f.replacement.capabilityTokens, ...extra.capabilityTokens]
            : kind === 'replaced'
              ? [...f.replacement.capabilityTokens, ...f.original.capabilityTokens]
              : f.replacement.capabilityTokens
      let commit = await externalCommit(f, tokens)
      if (kind === 'forged') {
        const frame = decode(mlsMessageDecoder, commit)
        if (frame?.wireformat !== wireformats.mls_public_message)
          throw new Error('Expected public external commit')
        const signature = frame.publicMessage.auth.signature.slice()
        const first = signature[0]
        if (first == null) throw new Error('Missing external signature')
        signature[0] = first ^ 1
        commit = encode(mlsMessageEncoder, {
          ...frame,
          publicMessage: {
            ...frame.publicMessage,
            auth: { ...frame.publicMessage.auth, signature },
          },
        })
      }
      const held = f.group.capabilityTokens
      const receiver = f.group.clone()
      await expect(receiver.processMessage({ message: commit })).rejects.toThrow()
      expect(receiver.epoch).toBe(f.group.epoch)
      const header = await f.group.readCommitHeader(commit)
      expect(header?.committerDID).toBeUndefined()
      expect(f.group.capabilityTokens).toEqual(held)
      expect(receiver.capabilityTokens).toEqual(held)
    } finally {
      vi.useRealTimers()
    }
  },
)

test('an external commit with a held credential still refuses a signed uncited token closure', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
  try {
    const f = await externalFixture()
    f.replacement = f.original
    const extra = await delegatedMember(81, 140)
    const commit = await externalCommit(f, [
      ...f.original.capabilityTokens,
      ...extra.capabilityTokens,
    ])
    await expect(f.group.clone().processMessage({ message: commit })).rejects.toThrow()
    expect((await f.group.readCommitHeader(commit))?.committerDID).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

import { describe, expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import {
  isGenerationExpired,
  isRatchetWindowExceeded,
  KUMIAI_KEY_RETENTION_CONFIG,
} from '../src/group-context.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'

const utf8 = new TextEncoder()

async function twoMemberGroup(groupID: string) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const { group: created } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: bob,
  })
  const added = await commitInvite({
    identity: identityForGroup(created),
    now: Date.now,
    group: created,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
  })
  return { aliceGroup: added.newGroup, bobGroup }
}

describe('isGenerationExpired', () => {
  test('matches the error a frame older than the retention window raises', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('generation-expired')
    const oldest = await aliceGroup.encrypt({ plaintext: utf8.encode('oldest') })
    for (let i = 0; i < KUMIAI_KEY_RETENTION_CONFIG.retainGenerations; i++) {
      await aliceGroup.encrypt({ plaintext: utf8.encode(`frame ${i}`) })
    }
    await bobGroup.decrypt({
      message: await aliceGroup.encrypt({ plaintext: utf8.encode('newest') }),
    })

    const failure = await bobGroup.decrypt({ message: oldest }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(Error)
    expect(isGenerationExpired(failure)).toBe(true)
  })

  test('does not match an unrelated error', () => {
    expect(isGenerationExpired(new Error('Desired gen in the past'))).toBe(false)
    expect(isGenerationExpired(new Error('MLS sender does not match hub publisher'))).toBe(false)
    expect(isGenerationExpired('Desired gen in the past')).toBe(false)
    expect(isGenerationExpired(undefined)).toBe(false)
  })
})

test('retention config uses kumiai names', () => {
  expect(KUMIAI_KEY_RETENTION_CONFIG).toEqual({
    retainGenerations: 256,
    retainEpochs: 1,
    maxForwardSteps: 512,
  })
})

test('a group decrypts a frame 512 generations ahead but not 513', async () => {
  for (const gap of [512, 513]) {
    const { aliceGroup, bobGroup } = await twoMemberGroup(`forward-boundary-${gap}`)
    for (let i = 0; i < gap; i++) await aliceGroup.encrypt({ plaintext: utf8.encode('skipped') })
    const message = await aliceGroup.encrypt({ plaintext: utf8.encode('boundary') })
    if (gap === 512)
      expect((await bobGroup.decrypt({ message })).payload).toEqual(utf8.encode('boundary'))
    else await expect(bobGroup.decrypt({ message })).rejects.toThrow()
  }
})

describe('isRatchetWindowExceeded', () => {
  test('recognises only the exact forward-window validation error', () => {
    const message = 'Desired generation too far in the future'
    expect(
      isRatchetWindowExceeded(Object.assign(new Error(message), { name: 'ValidationError' })),
    ).toBe(true)
    for (const value of [
      new Error(message),
      Object.assign(new Error('Cannot decrypt'), { name: 'ValidationError' }),
      Object.assign(new Error('Desired gen in the past'), { name: 'ValidationError' }),
      { name: 'ValidationError', message },
      message,
      null,
      undefined,
    ])
      expect(isRatchetWindowExceeded(value)).toBe(false)
  })
})

import { randomIdentity } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { isGenerationExpired, KUMIAI_KEY_RETENTION_CONFIG } from '../src/group-context.js'
import { ledgerEntryDigest } from '../src/ledger.js'

const utf8 = new TextEncoder()

async function twoMemberGroup(groupID: string) {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const { group: created } = await createGroup({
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
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
  const added = await commitInvite({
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
    ratchetTree: added.newGroup.state.ratchetTree,
    options: { resolveLedgerEntries },
  })
  return { aliceGroup: added.newGroup, bobGroup }
}

describe('isGenerationExpired', () => {
  test('matches the error a frame older than the retention window raises', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('generation-expired')
    const oldest = await aliceGroup.encrypt({ plaintext: utf8.encode('oldest') })
    for (let i = 0; i < KUMIAI_KEY_RETENTION_CONFIG.retainKeysForGenerations; i++) {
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

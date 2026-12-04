import { randomIdentity } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
} from '../src/group.js'
import { KUMIAI_KEY_RETENTION_CONFIG } from '../src/group-context.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { Invite } from '../src/types.js'
import {
  constructFromEngine,
  decodeEngine,
  encodeEngine,
  engineCheckpoint,
  engineContext,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'

const utf8 = new TextEncoder()
const text = new TextDecoder()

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
  const publish = (invite: Invite) => {
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  }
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
  publish(invite)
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
    options: { resolveLedgerEntries },
  })
  return { aliceGroup: added.newGroup, bobGroup, resolveLedgerEntries }
}

async function sealMany(sender: GroupHandle, count: number): Promise<Array<Uint8Array>> {
  const sealed: Array<Uint8Array> = []
  for (let i = 0; i < count; i++)
    sealed.push(await sender.encrypt({ plaintext: utf8.encode(`frame ${i}`) }))
  return sealed
}

// One sender ratchet is spent across several lanes; a newer frame on one lane can be
// opened before an older backlog on another. Every frame of the backlog must still open.
describe('out-of-order receive within an epoch', () => {
  test('a receiver opens an older backlog after a newer frame', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('out-of-order-backlog')
    const backlog = await sealMany(aliceGroup, 20)
    const newest = await aliceGroup.encrypt({ plaintext: utf8.encode('newest') })

    expect(text.decode((await bobGroup.decrypt({ message: newest })).payload)).toBe('newest')
    for (const [index, frame] of backlog.entries()) {
      expect(text.decode((await bobGroup.decrypt({ message: frame })).payload)).toBe(
        `frame ${index}`,
      )
    }
  })

  test('a backlog the size of the retention window opens after a newer frame', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('out-of-order-window')
    const size = KUMIAI_KEY_RETENTION_CONFIG.retainGenerations
    const backlog = await sealMany(aliceGroup, size)
    const newest = await aliceGroup.encrypt({ plaintext: utf8.encode('newest') })

    await bobGroup.decrypt({ message: newest })
    // The first frame is the oldest key the window keeps.
    expect(
      text.decode((await bobGroup.decrypt({ message: backlog[0] as Uint8Array })).payload),
    ).toBe('frame 0')
    expect(
      text.decode((await bobGroup.decrypt({ message: backlog[size - 1] as Uint8Array })).payload),
    ).toBe(`frame ${size - 1}`)
  })

  test('a frame older than the retention window is refused as in the past', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('out-of-order-expired')
    const size = KUMIAI_KEY_RETENTION_CONFIG.retainGenerations
    const backlog = await sealMany(aliceGroup, size + 1)
    const newest = await aliceGroup.encrypt({ plaintext: utf8.encode('newest') })

    await bobGroup.decrypt({ message: newest })
    await expect(bobGroup.decrypt({ message: backlog[0] as Uint8Array })).rejects.toThrow(
      'Desired gen in the past',
    )
    expect(
      text.decode((await bobGroup.decrypt({ message: backlog[1] as Uint8Array })).payload),
    ).toBe('frame 1')
  })

  test('the retention survives a persist and restore of the receiver', async () => {
    const { aliceGroup, bobGroup, resolveLedgerEntries } =
      await twoMemberGroup('out-of-order-restore')
    const checkpoint = decodeEngine(encodeEngine(engineCheckpoint(bobGroup)))
    if (checkpoint == null) throw new Error('Missing receiver checkpoint')
    const restored = await restoreFromState({
      ...checkpoint,
      credential: bobGroup.credential,
      ledgerEntries: bobGroup.ledgerTokens,
      options: { resolveLedgerEntries },
    })
    const backlog = await sealMany(aliceGroup, 20)
    await restored.decrypt({
      message: await aliceGroup.encrypt({ plaintext: utf8.encode('newest') }),
    })
    // Persisted with the skipped keys, then restored again: they still open.
    const saved = decodeEngine(encodeEngine(engineCheckpoint(restored)))
    if (saved == null) throw new Error('Missing restored checkpoint')
    const again = await restoreFromState({
      ...saved,
      credential: restored.credential,
      ledgerEntries: restored.ledgerTokens,
      options: { resolveLedgerEntries },
    })
    for (const [index, frame] of backlog.entries()) {
      expect(text.decode((await again.decrypt({ message: frame })).payload)).toBe(`frame ${index}`)
    }
  })

  test('a newer frame beyond the ts-mls default forward window still opens', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('out-of-order-forward')
    // ts-mls refuses a jump beyond 200 generations by default.
    await sealMany(aliceGroup, 300)
    const newest = await aliceGroup.encrypt({ plaintext: utf8.encode('newest') })
    expect(text.decode((await bobGroup.decrypt({ message: newest })).payload)).toBe('newest')
  })

  test('a handle built on a caller context without a client config gets the kumiai retention', async () => {
    const { bobGroup } = await twoMemberGroup('out-of-order-caller-context')
    const { clientConfig: _omitted, ...context } = engineContext(bobGroup)
    const handle = await constructFromEngine({
      state: engineState(bobGroup),
      credential: bobGroup.credential,
      context,
      ledger: bobGroup.ledger,
    })
    // The same retention before and after a commit, which rebuilds the context.
    expect(engineContext(handle).clientConfig?.keyRetentionConfig).toEqual({
      retainKeysForGenerations: KUMIAI_KEY_RETENTION_CONFIG.retainGenerations,
      retainKeysForEpochs: KUMIAI_KEY_RETENTION_CONFIG.retainEpochs,
      maximumForwardRatchetSteps: KUMIAI_KEY_RETENTION_CONFIG.maxForwardSteps,
    })
  })
})

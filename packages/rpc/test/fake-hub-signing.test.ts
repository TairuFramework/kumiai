import { deriveChainID, hubKeyPairFromSeed, verifyHubStatement } from '@kumiai/hub-chain'
import { FakeHub } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

import { createFakeCrypto, signFakeRotation } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import {
  buildInviteCommit,
  buildLedgerCommit,
  buildRemoveCommit,
  buildReplaceCommit,
  makeMLSPeer,
} from './fixtures/peer.js'

const hubAnchor = {
  genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
  initialControllerKey: null,
}
const transcript = {
  chainID: deriveChainID(hubAnchor.genesisKey),
  committerDID: 'did:key:alice',
  commitTopic: toB64U(new Uint8Array(32)),
  expectedHead: null,
  publishID: 'rotation',
}

test.each([1, 3])('fake rotation refuses child epoch %s for parent epoch 1', (childEpoch) => {
  expect(() => signFakeRotation({ epoch: 1, childEpoch, hubAnchor, transcript })).toThrow()
})

test('memory recovery secret refuses 31 bytes and accepts 32 bytes', async () => {
  for (const length of [31, 32]) {
    const mls = createMemoryGroupMLS({ recoverySecret: new Uint8Array(length) })
    const read = Promise.resolve().then(() => mls.exportRecoverySecret())
    if (length === 31) await expect(read).rejects.toThrow()
    else expect(await read).toHaveLength(32)
  }
})

for (const kind of ['ledger', 'invite', 'remove', 'replace'] as const) {
  test.each([
    { name: 'default', secret: undefined },
    { name: 'custom', secret: new Uint8Array(32).fill(0x91) },
  ])(
    `fake ${kind} pending rotation signs at the parent epoch and closes on acceptance with $name secret`,
    async ({ secret }) => {
      const crypto = createFakeCrypto({
        epoch: 1,
        localDID: transcript.committerDID,
        hubAnchor,
        secret,
      })
      const mls = createMemoryGroupMLS({
        appSecret: secret,
        hubAnchor,
        epoch: 1,
        localDID: transcript.committerDID,
        members: [transcript.committerDID, 'did:key:bob'],
        onAdvance: crypto.setEpoch,
      })
      const member = makeMLSPeer({
        hub: new FakeHub(),
        localDID: transcript.committerDID,
        recoverySecret: new Uint8Array(32),
        options: { crypto, mls },
      })
      try {
        const build =
          kind === 'ledger'
            ? buildLedgerCommit({ member, tokens: [] })
            : kind === 'remove'
              ? buildRemoveCommit({ member, victimDID: 'did:key:bob' })
              : kind === 'replace'
                ? buildReplaceCommit({ member, inviteeDID: 'did:key:bob' })
                : buildInviteCommit({ member, inviteeDID: 'did:key:carol' })
        const pending = await build()
        if (pending.signRotation == null) throw new Error('Missing pending rotation signer')
        const parent = await crypto.hubEpochKey()
        const rotation = await pending.signRotation(transcript)
        expect(
          verifyHubStatement({
            signed: rotation.signed,
            publicKey: parent.publicKey,
            kind: 'rotation',
          }).epoch,
        ).toBe(2)
        await pending.onAccepted()
        await expect(pending.signRotation(transcript)).rejects.toThrow('discarded or accepted')
      } finally {
        await member.peer.dispose()
      }
    },
  )
}

test('a fake pending rotation refuses when the parent advances before acceptance', async () => {
  const crypto = createFakeCrypto({ epoch: 1, hubAnchor })
  const mls = createMemoryGroupMLS({ hubAnchor, epoch: 1, onAdvance: crypto.setEpoch })
  const member = makeMLSPeer({
    hub: new FakeHub(),
    localDID: transcript.committerDID,
    recoverySecret: new Uint8Array(32),
    options: { crypto, mls },
  })
  try {
    const pending = await buildLedgerCommit({ member, tokens: [] })()
    if (pending.signRotation == null) throw new Error('Missing pending rotation signer')
    mls.adopt(pending.commit)
    await expect(pending.signRotation(transcript)).rejects.toThrow(
      'child epoch must follow parent epoch',
    )
  } finally {
    await member.peer.dispose()
  }
})

test.each(['genesisKey', 'initialControllerKey'] as const)(
  'fake crypto refuses a torsion key in %s',
  (field) => {
    const mixed = new Uint8Array(
      Buffer.from('5252cc0a7f208133b620acbd4537eba2a4123bf0a8c2e4f980c3b31bb69765ea', 'hex'),
    )
    expect(() => createFakeCrypto({ hubAnchor: { ...hubAnchor, [field]: mixed } })).toThrow()
  },
)

test('fake crypto owns its hub anchor bytes even with shared backing', async () => {
  const genesisKey = new Uint8Array(new SharedArrayBuffer(32))
  genesisKey.set(hubAnchor.genesisKey)
  const crypto = createFakeCrypto({ hubAnchor: { ...hubAnchor, genesisKey } })
  genesisKey.set(hubKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey)
  const proof = await crypto.signHubProof({
    chainID: transcript.chainID,
    audience: 'hub',
    requesterDID: transcript.committerDID,
    issuedAt: 123,
  })
  expect(
    verifyHubStatement({
      signed: proof.signed,
      publicKey: (await crypto.hubEpochKey()).publicKey,
      kind: 'proof',
    }).chainID,
  ).toEqual(transcript.chainID)
})

test('a discarded fake pending commit refuses to sign a rotation', async () => {
  const crypto = createFakeCrypto({ epoch: 1, hubAnchor })
  const mls = createMemoryGroupMLS({ hubAnchor, epoch: 1, onAdvance: crypto.setEpoch })
  const member = makeMLSPeer({
    hub: new FakeHub(),
    localDID: transcript.committerDID,
    recoverySecret: new Uint8Array(32),
    options: { crypto, mls },
  })
  try {
    const pending = await buildLedgerCommit({ member, tokens: [] })()
    if (pending.signRotation == null) throw new Error('Missing pending rotation signer')
    pending.onDiscarded()
    await expect(pending.signRotation(transcript)).rejects.toThrow(
      'signRotation: the commit was discarded or accepted',
    )
    expect(mls.epoch()).toBe(1)
  } finally {
    await member.peer.dispose()
  }
})

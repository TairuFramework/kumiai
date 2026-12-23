import { GroupHandle, HUB_EPOCH_KEY_LABEL, serializeGroupState } from '@kumiai/mls'
import {
  createRegistryGroupCrypto,
  deriveEntryKey,
  ENTRY_SEAL_LABEL,
  openEntries,
  sealEntriesForHandle,
} from '@kumiai/mls-rpc'
import { APP_TOPIC_LABEL, FrameEpochError } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { localAnchorPeer } from './fixtures/activation.js'
import {
  createRegistryCryptoGroup,
  registryEpoch as currentEpoch,
  type RegistryCryptoGroup,
} from './fixtures/registry-world.js'

const groups: Array<RegistryCryptoGroup> = []

async function setup() {
  const group = await createRegistryCryptoGroup(`registry-crypto-${groups.length}`)
  groups.push(group)
  return group
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const state of groups.splice(0)) {
    for (const registry of state.restarts) await registry.dispose()
    for (const member of state.group.members) await member.registry.dispose()
  }
})

test('a concurrent wrong-AAD unwrap of the same ciphertext cannot ride the correct one', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })

  const topicA = new TextEncoder().encode('topic/a')
  const topicB = new TextEncoder().encode('topic/b')
  const plaintext = crypto.getRandomValues(new Uint8Array(48))
  const framed = await aliceCrypto.wrap({ bytes: plaintext, aad: topicA })

  const [right, wrong] = await Promise.allSettled([
    bobCrypto.unwrap({ bytes: framed, expectedAAD: topicA }),
    bobCrypto.unwrap({ bytes: framed, expectedAAD: topicB }),
  ])
  expect(right.status).toBe('fulfilled')
  expect(wrong.status).toBe('rejected')
  if (right.status === 'fulfilled') {
    expect(right.value.payload).toEqual(plaintext)
  }
})

test('a refused decrypt rejects to the caller and never escapes unhandled', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })

  const framed = await aliceCrypto.wrap({ bytes: new TextEncoder().encode('opened once') })
  await bobCrypto.unwrap({ bytes: framed })

  await expect(bobCrypto.unwrap({ bytes: framed })).rejects.toThrow()
})

test('the app topic secret is the MLS exporter under the caller label', async () => {
  const s = await setup()
  const { groupID, aliceRegistry } = s
  const crypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const { secret } = await crypto.exportSecret({ label: APP_TOPIC_LABEL })
  const expected = await aliceRegistry.readHandle({
    groupID,
    fn: (h) => h.exportSecret({ label: APP_TOPIC_LABEL, context: new Uint8Array(), length: 32 }),
  })
  expect(secret).toEqual(expected)
})

test('unwrap refuses another epoch before spending a receive key', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const stale = await aliceCrypto.wrap({ bytes: new TextEncoder().encode('old') })
  const staleEpoch = aliceCrypto.frameEpoch(stale)
  const invite = await s.invite()
  await s.process(bobRegistry, invite.commitMessage)
  const before = await bobRegistry.readHandle({
    groupID,
    fn: (handle) => serializeGroupState(handle).mlsState,
  })
  const refusal = await Promise.resolve(bobCrypto.unwrap({ bytes: stale })).catch(
    (error: unknown) => error,
  )
  expect(refusal).toBeInstanceOf(FrameEpochError)
  expect(refusal).toMatchObject({
    frameEpoch: staleEpoch,
    handleEpoch: (staleEpoch as number) + 1,
  })
  expect(
    await bobRegistry.readHandle({ groupID, fn: (handle) => serializeGroupState(handle).mlsState }),
  ).toEqual(before)
})

test('sealing for a supplied handle retains its epoch after the registry advances', async () => {
  const s = await setup()
  const handle = await s.aliceRegistry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  const epoch = Number(handle.epoch)
  const key = await deriveEntryKey({ handle })
  await s.invite()
  expect(await currentEpoch(s.aliceRegistry, s.groupID)).toBe(epoch + 1)
  const read = vi.spyOn(s.aliceRegistry, 'readHandle')
  const entries = new TextEncoder().encode('companion for the captured epoch')
  const result = await sealEntriesForHandle({ handle, entries, runtime: createRuntime() })
  expect(read).not.toHaveBeenCalled()
  expect(result.epoch).toBe(epoch)
  expect(openEntries({ key, sealed: result.sealed })).toEqual(entries)
  key.fill(0)
})

test('sealEntries draws a fresh nonce for every seal', async () => {
  const s = await setup()
  const { groupID, aliceRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })

  const entries = new TextEncoder().encode('same bodies, twice')
  const first = await aliceCrypto.sealEntries(entries)
  const second = await aliceCrypto.sealEntries(entries)

  expect(second).not.toEqual(first)
  expect(second.sealed.subarray(1, 25)).not.toEqual(first.sealed.subarray(1, 25))
  await expect(aliceCrypto.openEntries(second.sealed)).resolves.toEqual(entries)
})

test('openEntries names an unsupported version apart from an AEAD refusal', async () => {
  const s = await setup()
  const { groupID, aliceRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })

  const sealed = await aliceCrypto.sealEntries(new TextEncoder().encode('entry bodies'))

  const futureVersion = Uint8Array.from(sealed.sealed)
  futureVersion[0] = 2
  await expect(aliceCrypto.openEntries(futureVersion)).rejects.toThrow(/unsupported blob version 2/)

  const tampered = Uint8Array.from(sealed.sealed)
  tampered[tampered.length - 1] = (tampered[tampered.length - 1] as number) ^ 0xff
  await expect(aliceCrypto.openEntries(tampered)).rejects.toThrow()
  await expect(aliceCrypto.openEntries(tampered)).rejects.not.toThrow(/unsupported blob version/)
})

test('entry seals retain the deployed v1 bytes', async () => {
  const key = Uint8Array.from({ length: 32 }, (_, index) => index)
  const nonce = Uint8Array.from({ length: 24 }, (_, index) => index)
  const entries = new TextEncoder().encode('signed, content-addressed entry bodies')
  const v1Blob = Uint8Array.from(
    Buffer.from(
      '01000102030405060708090a0b0c0d0e0f1011121314151617edab6811f5b6a18e502b48baae3cdcc52a234cd798a56e8e1b3a5ad849df8c793c69d28d2414b5101ac53b6f67e71c6b474da8629dc6',
      'hex',
    ),
  )
  const s = await setup()
  vi.spyOn(GroupHandle.prototype, 'exportSecret').mockImplementation(
    async ({ label, context, length }) => {
      if (label !== ENTRY_SEAL_LABEL || context.length !== 0 || length !== 32)
        throw new Error('unexpected entry key export')
      return Uint8Array.from(key)
    },
  )
  const runtime = createRuntime({
    getRandomValues: (array) => {
      if (!(array instanceof Uint8Array)) throw new Error('expected a nonce byte array')
      array.set(nonce)
      return array
    },
  })
  const groupCrypto = createRegistryGroupCrypto({
    registry: s.aliceRegistry,
    groupID: s.groupID,
    initialEpoch: 7,
    runtime,
  })

  await expect(groupCrypto.openEntries(v1Blob)).resolves.toEqual(entries)
  const { sealed } = await groupCrypto.sealEntries(entries)
  expect(sealed[0]).toBe(1)
  expect(sealed.length).toBe(1 + 24 + entries.length + 16)
  expect(sealed).toEqual(v1Blob)
})

test('registry export refuses the hub epoch-key label for every length', async () => {
  const s = await setup()
  const crypto = createRegistryGroupCrypto({
    registry: s.aliceRegistry,
    groupID: s.groupID,
    initialEpoch: await currentEpoch(s.aliceRegistry, s.groupID),
    runtime: createRuntime(),
  })
  for (const label of [HUB_EPOCH_KEY_LABEL, 'kumiai/tunnel/v1/seal-key']) {
    for (const length of [undefined, 16, 64]) {
      await expect(
        Promise.resolve().then(() => crypto.exportSecret({ label, length })),
      ).rejects.toThrow(`exportSecret: label '${label}' is reserved`)
    }
  }
})

test('both crypto paths report isolated local hub anchors', async () => {
  for (const anchored of [false, true]) {
    const f = await localAnchorPeer({ anchored, registry: true })
    const calls = [
      vi.spyOn(f.hub, 'info'),
      vi.spyOn(f.hub, 'subscribe'),
      vi.spyOn(f.hub, 'unsubscribe'),
      vi.spyOn(f.hub, 'publish'),
      vi.spyOn(f.hub, 'fetchTopic'),
      vi.spyOn(f.hub, 'receive'),
    ]
    try {
      expect(await f.crypto.hubAnchor()).toEqual(await f.mls.hubAnchor())
      const keys = await f.crypto.hubAnchor()
      if (keys == null) expect(anchored).toBe(false)
      else {
        expect((await f.stores.anchorStore.load())?.proved).toMatchObject({ epoch: 0 })
        expect(await f.stores.registrationStore.get()).toBeNull()
        keys.genesisKey.fill(0)
        keys.initialControllerKey?.fill(0)
        expect(await f.crypto.hubAnchor()).toEqual(f.anchor)
        expect(await f.mls.hubAnchor()).toEqual(f.anchor)
      }
      expect(calls.reduce((total, call) => total + call.mock.calls.length, 0)).toBe(0)
      await f.hub.info?.()
      expect(calls[0]).toHaveBeenCalledOnce()
    } finally {
      await f.dispose()
    }
  }
})

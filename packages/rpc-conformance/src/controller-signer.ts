import { encodeHubStatement, hubKeyPairFromSeed, verifyHubStatement } from '@kumiai/hub-chain'
import { describe, expect, test } from 'vitest'

import type { ConformanceControllerKey } from './adoption-obligations.js'

export type ConformanceControllerSignature = { alg: 'Ed25519'; bytes: Uint8Array }
export type ConformanceControllerSignRequest = {
  groupID: string
  publishID: string
  genesisKey: ConformanceControllerKey
  controllerKey: ConformanceControllerKey
  statement: Uint8Array
  signal?: AbortSignal
}
export type ConformanceControllerSigner = {
  controllerKey(params: { genesisKey: ConformanceControllerKey }): Promise<ConformanceControllerKey>
  signController(
    request: ConformanceControllerSignRequest,
  ): Promise<ConformanceControllerSignature | null>
}
export type ControllerSignerConformanceParams = {
  label: string
  createSigner(): {
    signer: ConformanceControllerSigner
    restart(): ConformanceControllerSigner | Promise<ConformanceControllerSigner>
  }
}

export function testControllerSignerConformance(params: ControllerSignerConformanceParams): void {
  describe(`ControllerSigner conformance - ${params.label}`, () => {
    const key = (seed: number): ConformanceControllerKey => ({
      alg: 'Ed25519',
      bytes: hubKeyPairFromSeed(new Uint8Array(32).fill(seed)).publicKey,
    })
    const genesisKey = key(1)
    const statement = () =>
      encodeHubStatement({
        kind: 'controllerAdoption',
        chainID: new Uint8Array(32).fill(2),
        parent: new Uint8Array(32).fill(3),
        child: new Uint8Array(32).fill(4),
        seq: 1,
      })
    test('persists the controller secret before returning and repeats its key across restart', async () => {
      const fixture = params.createSigner()
      const controllerKey = await fixture.signer.controllerKey({
        genesisKey: structuredClone(genesisKey),
      })
      const restarted = await fixture.restart()
      const bytes = statement()
      const signature = await restarted.signController({
        groupID: 'group',
        publishID: 'publish',
        genesisKey,
        controllerKey,
        statement: bytes,
      })
      expect(signature?.alg).toBe('Ed25519')
      if (signature == null) throw new Error('Persisted controller secret missing')
      expect(() =>
        verifyHubStatement({
          signed: { statement: bytes, signature: signature.bytes },
          publicKey: controllerKey.bytes,
          kind: 'controllerAdoption',
        }),
      ).not.toThrow()
      expect(await restarted.controllerKey({ genesisKey: structuredClone(genesisKey) })).toEqual(
        controllerKey,
      )
      expect(
        await fixture.signer.controllerKey({ genesisKey: structuredClone(genesisKey) }),
      ).toEqual(controllerKey)
    })
    test('retains keys for two genesis keys across restart', async () => {
      const fixture = params.createSigner()
      const groups = []
      for (const genesisKey of [key(1), key(2)]) {
        const controllerKey = await fixture.signer.controllerKey({ genesisKey })
        groups.push({ genesisKey, controllerKey })
      }
      const restarted = await fixture.restart()
      for (const group of groups) {
        const bytes = statement()
        const signature = await restarted.signController({
          ...group,
          groupID: 'group',
          publishID: 'publish',
          statement: bytes,
        })
        if (signature == null) throw new Error('Persisted controller secret missing')
        expect(
          verifyHubStatement({
            signed: { statement: bytes, signature: signature.bytes },
            publicKey: group.controllerKey.bytes,
            kind: 'controllerAdoption',
          }).seq,
        ).toBe(1)
        expect(await restarted.controllerKey({ genesisKey: group.genesisKey })).toEqual(
          group.controllerKey,
        )
      }
    })
    test('concurrent first key requests persist one stable controller', async () => {
      const fixture = params.createSigner()
      const keys = await Promise.all(
        Array.from({ length: 10 }, () =>
          fixture.signer.controllerKey({ genesisKey: structuredClone(genesisKey) }),
        ),
      )
      const first = keys[0]
      if (first == null) throw new Error('Missing controller key')
      expect(
        keys.every(
          (value) =>
            value.alg === first.alg &&
            value.bytes.every((byte, index) => byte === first.bytes[index]),
        ),
      ).toBe(true)
      const restarted = await fixture.restart()
      expect(await restarted.controllerKey({ genesisKey })).toEqual(first)
      const bytes = statement()
      const signature = await restarted.signController({
        groupID: 'group',
        publishID: 'publish',
        genesisKey,
        controllerKey: first,
        statement: bytes,
      })
      if (signature == null) throw new Error('Concurrent controller secret missing')
      expect(
        verifyHubStatement({
          signed: { statement: bytes, signature: signature.bytes },
          publicKey: first.bytes,
          kind: 'controllerAdoption',
        }).seq,
      ).toBe(1)
    })
    test('signs the exact request bytes and permits changed bytes for the same publish ID', async () => {
      const { signer } = params.createSigner()
      const controllerKey = await signer.controllerKey({ genesisKey })
      for (const seq of [1, 2]) {
        const bytes = statement()
        bytes[bytes.length - 1] = seq
        const before = bytes.slice()
        const signature = await signer.signController({
          groupID: 'group',
          publishID: 'publish',
          genesisKey,
          controllerKey,
          statement: bytes,
        })
        expect(bytes).toEqual(before)
        expect(signature?.alg).toBe('Ed25519')
        if (signature == null) throw new Error('Missing signature')
        expect(
          verifyHubStatement({
            signed: { statement: before, signature: signature.bytes },
            publicKey: controllerKey.bytes,
            kind: 'controllerAdoption',
          }).seq,
        ).toBe(seq)
      }
    })
    test('returns null for a controller key it does not hold', async () => {
      const { signer } = params.createSigner()
      await signer.controllerKey({ genesisKey })
      expect(
        await signer.signController({
          groupID: 'group',
          publishID: 'publish',
          genesisKey,
          controllerKey: key(9),
          statement: statement(),
        }),
      ).toBeNull()
    })
    test('rejects unknown algorithms for genesis and signing keys', async () => {
      const { signer } = params.createSigner()
      const unknown = Object.assign(key(1), { alg: 'unknown' })
      await expect(signer.controllerKey({ genesisKey: unknown })).rejects.toThrow()
      const controllerKey = await signer.controllerKey({ genesisKey })
      for (const request of [
        { genesisKey: unknown, controllerKey },
        { genesisKey, controllerKey: unknown },
      ]) {
        await expect(
          signer.signController({
            ...request,
            groupID: 'group',
            publishID: 'publish',
            statement: statement(),
          }),
        ).rejects.toThrow()
      }
    })
  })
}

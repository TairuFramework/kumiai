import { defer } from '@sozai/async'
import { describe, expect, test } from 'vitest'

import { encodeClientState } from '../src/codec.js'
import * as mls from '../src/index.js'
import { carryReceiveFixture as fixture, restore } from './fixtures/carry-receive-progress.js'

const utf8 = new TextEncoder()

describe('GroupHandle.carryReceiveProgress', () => {
  test('open after build does not reopen', async () => {
    const { aliceGroup, bobGroup, candidate } = await fixture('carry-open')
    const frame1 = await bobGroup.encrypt({ plaintext: utf8.encode('one') })
    const frame2 = await bobGroup.encrypt({ plaintext: utf8.encode('two') })
    const nextTree = structuredClone(candidate.state.secretTree)
    const nextAuthenticator = candidate.state.keySchedule.epochAuthenticator.slice()
    await expect(aliceGroup.decrypt({ message: frame1 })).resolves.toMatchObject({
      payload: utf8.encode('one'),
    })

    await aliceGroup.carryReceiveProgress(candidate)
    expect(candidate.epoch).toBe(2n)
    expect(candidate.state.secretTree).toEqual(nextTree)
    expect(candidate.state.keySchedule.epochAuthenticator).toEqual(nextAuthenticator)
    const adopted = await restore(candidate)
    await expect(adopted.decrypt({ message: frame1 })).rejects.toThrow()
    await expect(adopted.decrypt({ message: frame2 })).resolves.toMatchObject({
      payload: utf8.encode('two'),
    })
  })

  test('seal after build never repeats a generation', async () => {
    const { aliceGroup, candidate } = await fixture('carry-seal')
    const epoch = aliceGroup.epoch
    const leaf = aliceGroup.state.privatePath.leafIndex * 2
    // An unexpanded leaf has not consumed an application generation.
    expect(
      candidate.state.historicalReceiverData.get(epoch)?.secretTree.leafNodes[leaf]?.application
        .generation ?? 0,
    ).toBe(0)
    await aliceGroup.encrypt({ plaintext: utf8.encode('one') })
    await aliceGroup.encrypt({ plaintext: utf8.encode('two') })

    await aliceGroup.carryReceiveProgress(candidate)
    expect(aliceGroup.state.secretTree.leafNodes[leaf]?.application.generation).toBe(2)
    expect(
      candidate.state.historicalReceiverData.get(epoch)?.secretTree.leafNodes[leaf]?.application
        .generation,
    ).toBe(2)
  })

  test('evicted epoch not resurrected', async () => {
    const { aliceGroup, candidate: built, earlierSender } = await fixture('carry-evicted')
    const candidate = await restore(built)
    const frame = await earlierSender.encrypt({ plaintext: utf8.encode('earlier') })
    expect(candidate.state.historicalReceiverData.has(0n)).toBe(true)
    await expect(aliceGroup.decrypt({ message: frame })).resolves.toMatchObject({
      payload: utf8.encode('earlier'),
    })
    aliceGroup.state.historicalReceiverData.delete(0n)
    await expect(aliceGroup.decrypt({ message: frame })).rejects.toThrow()

    await aliceGroup.carryReceiveProgress(candidate)
    await expect(candidate.decrypt({ message: frame })).rejects.toThrow()
    expect([...candidate.state.historicalReceiverData.keys()]).toEqual([1n])
    expect(aliceGroup.state.historicalReceiverData.has(0n)).toBe(false)
    const adopted = await restore(candidate)
    await expect(adopted.decrypt({ message: frame })).rejects.toThrow()
  })

  test('carries earlier retained epoch progress without adding absent epochs', async () => {
    const { aliceGroup, candidate, earlierSender } = await fixture('carry-earlier')
    const frame = await earlierSender.encrypt({ plaintext: utf8.encode('earlier') })
    await aliceGroup.decrypt({ message: frame })
    await aliceGroup.carryReceiveProgress(candidate)
    await expect(candidate.decrypt({ message: frame })).rejects.toThrow()

    candidate.state.historicalReceiverData.delete(0n)
    await aliceGroup.carryReceiveProgress(candidate)
    expect([...candidate.state.historicalReceiverData.keys()]).toEqual([1n])
  })

  test('carry under interleaved seal serialises with an in-flight decrypt', async () => {
    const { aliceGroup, bobGroup, candidate } = await fixture('carry-interleaved')
    const frame1 = await bobGroup.encrypt({ plaintext: utf8.encode('one') })
    const frame2 = await bobGroup.encrypt({ plaintext: utf8.encode('two') })
    const entered = defer<void>()
    const release = defer<void>()
    const opening = aliceGroup.decryptStaged({
      message: frame1,
      opts: {},
      persist: async () => {
        entered.resolve()
        await release.promise
      },
    })
    await entered.promise
    const decrypting = aliceGroup.decrypt({ message: frame2 })
    const carrying = aliceGroup.carryReceiveProgress(candidate)
    const sealing = aliceGroup.encrypt({ plaintext: utf8.encode('after carry') })
    release.resolve()
    await Promise.all([opening, decrypting, carrying, sealing])

    await expect(candidate.decrypt({ message: frame1 })).rejects.toThrow()
    await expect(candidate.decrypt({ message: frame2 })).rejects.toThrow()
  })

  test('copied secrets survive later use of the current handle', async () => {
    const { aliceGroup, bobGroup, candidate } = await fixture('carry-copy')
    const frame1 = await bobGroup.encrypt({ plaintext: utf8.encode('one') })
    const frame2 = await bobGroup.encrypt({ plaintext: utf8.encode('two') })
    await aliceGroup.decrypt({ message: frame1 })
    await aliceGroup.carryReceiveProgress(candidate)
    await aliceGroup.decrypt({ message: frame2 })
    await expect(candidate.decrypt({ message: frame2 })).resolves.toMatchObject({
      payload: utf8.encode('two'),
    })
  })

  test('identity mismatch rejects without changing the candidate', async () => {
    const { aliceGroup } = await fixture('carry-identity')
    const { candidate } = await fixture('carry-identity')
    const before = encodeClientState(candidate.state)
    await expect(aliceGroup.carryReceiveProgress(candidate)).rejects.toBeInstanceOf(
      mls.CarryIdentityError,
    )
    expect(encodeClientState(candidate.state)).toEqual(before)
  })

  test('missing current epoch history rejects without changing the candidate', async () => {
    const { aliceGroup, candidate } = await fixture('carry-missing')
    candidate.state.historicalReceiverData.delete(aliceGroup.epoch)
    const before = encodeClientState(candidate.state)
    await expect(aliceGroup.carryReceiveProgress(candidate)).rejects.toBeInstanceOf(
      mls.CarryIdentityError,
    )
    expect(encodeClientState(candidate.state)).toEqual(before)
  })
})

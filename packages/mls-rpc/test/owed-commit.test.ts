import {
  CommitAuthoringRefusedError,
  commitKeyRotation,
  decodeClientState,
  type GroupHandle,
  readMessageEpoch,
} from '@kumiai/mls'
import { type AdoptionWrite, asLogPosition, controlAdoptionAllowed } from '@kumiai/rpc'
import { expect, test } from 'vitest'

import { createControlAdoptionPort } from '../src/control-adoption.js'
import { decodeControlJournal } from '../src/control-journal.js'
import {
  drainRegistryMaintenance,
  gateRegistryMaintenance,
  registryLeaseSnapshot,
} from '../src/testing.js'
import { accessKinds, authoringAccessFixture, rotationIntent } from './fixtures/authoring-access.js'
import { registryFixtureObserveRestoredControl } from './fixtures/registry.js'
import { testRegistryBackgroundWarmup } from './fixtures/registry-maintenance.js'

for (const kind of accessKinds.filter((kind) => kind !== 'registry')) {
  test.each([
    'own proposal',
    'foreign proposal',
    'receive after evidence',
    'foreign proposal after reconstruction',
    'history eviction',
    'history eviction after reconstruction',
    'own sends after capture',
  ] as const)(`${kind}: %s after built-save`, async (move) => {
    const f = await authoringAccessFixture(kind, 'member', 'gated')
    try {
      const send = async (bytes: Uint8Array) =>
        f.access.mutate((handle) => handle.encrypt({ plaintext: bytes }))
      if (move === 'own sends after capture') {
        await f.control().apply({ putOperations: [rotationIntent] }, 'intent')
        const port = f.port()
        expect(
          (
            await port.prepareBuild(rotationIntent, async (host) => {
              const encrypted = await send(new Uint8Array([11]))
              expect(readMessageEpoch(encrypted)).toBe(BigInt(host.epoch))
              await f.remote.handle.decrypt({ message: encrypted })
              return { payload: host.commit, publishID: 'own-send', expectedHead: null }
            })
          ).kind,
        ).toBe('saved')
      } else expect((await f.owe()).kind).toBe('saved')
      const slot = (await f.control().load()).commitOnce
      if (slot === null) throw new Error('Missing slot')
      const source = await f.access.readControl(async ({ source }) => source)
      const proof = {
        source,
        coverage: 'complete' as const,
        position: asLogPosition('000001'),
        payloadDigest: slot.payloadDigest,
      }
      await f.control().apply({ commitOnce: { ...slot, acceptedAs: proof.position } }, 'accepted')
      const expected = await f.access.readControl(async ({ source }) => ({
        ...source,
        occurrence: proof,
      }))
      const write: AdoptionWrite = {
        mutationID: 'adopted',
        changes: {
          commitOnce: null,
          putOutcomes: [
            {
              id: crypto.randomUUID(),
              opID: slot.opID,
              at: Date.now(),
              kind: 'landed',
              position: proof.position,
            },
          ],
          deleteOperations: [slot.opID],
          putApplied: [
            {
              epoch: slot.epoch,
              digest: slot.digest,
              payloadDigest: slot.payloadDigest,
              sequenceID: proof.position,
              opID: slot.opID,
              removed: false,
            },
          ],
          cursor: { position: proof.position, epoch: slot.epoch + 1 },
        },
      }
      if (move === 'own proposal') {
        const prior = await f.stored()
        const bare = await f.restoreStored(prior.state)
        const proposal = await bare.proposeSelfRemoval()
        await f.remote.handle.processMessage({ message: proposal.frame })
        await f.rawSave(bare, prior.version)
        await expect(f.remote.handle.processMessage({ message: slot.payload })).rejects.toThrow(
          'Desired gen in the past',
        )
      } else if (move.startsWith('foreign proposal')) {
        const proposer = f.real.members[1]
        if (proposer === undefined) throw new Error('Missing proposer')
        const proposal = await proposer.handle.proposeSelfRemoval()
        await f.access.mutate((handle) => handle.processMessage({ message: proposal.frame }))
        if (move.endsWith('reconstruction')) await f.reconstruct()
      } else if (move.startsWith('history eviction')) {
        await f.access.mutate(async (handle) => {
          expect(handle.state.historicalReceiverData.size).toBeGreaterThan(0)
          handle.state.historicalReceiverData.clear()
        })
        if (move.endsWith('reconstruction')) await f.reconstruct()
      } else if (move === 'own sends after capture') {
        const message = await send(new Uint8Array([12]))
        await f.remote.handle.decrypt({ message })
        await f.remote.handle.processMessage({ message: slot.payload })
      } else {
        const message = await f.remote.handle.encrypt({ plaintext: new Uint8Array([42]) })
        await f.access.mutate((handle) => handle.decrypt({ message }))
      }
      const before = await f.stored()
      const port = createControlAdoptionPort({
        access: f.access,
        control: f.control(),
        restoreCandidate: f.restoreCandidate,
      })
      const adopting = port.adopt(slot.journal, expected, write)
      if (move === 'own proposal') {
        await expect(adopting).rejects.toMatchObject({ name: 'SavedControlCompatibilityError' })
        expect(await f.stored()).toEqual(before)
      } else {
        await expect(adopting).resolves.toBe('installed')
        const adopted = await f.access.read((handle) => handle)
        expect(adopted.state.unappliedProposals).toEqual({})
        if (move.startsWith('history eviction'))
          expect([...adopted.state.historicalReceiverData.keys()]).toEqual([BigInt(slot.epoch)])
        expect(adopted.state.keySchedule.epochAuthenticator).toEqual(
          decodeControlJournal(slot.journal).candidateAuthenticator,
        )
        if (move === 'own sends after capture') {
          const leaf = adopted.state.privatePath.leafIndex * 2
          const retained = adopted.state.historicalReceiverData.get(BigInt(slot.epoch))
          expect(retained?.secretTree.leafNodes[leaf]?.application.generation).toBe(2)
          const priorHistory = structuredClone(retained)
          const message = await send(new Uint8Array([13]))
          expect(readMessageEpoch(message)).toBe(BigInt(slot.epoch + 1))
          expect((await f.remote.handle.decrypt({ message })).payload).toEqual(new Uint8Array([13]))
          await f.access.read((handle) => {
            expect(handle.state.secretTree.leafNodes[leaf]?.application.generation).toBe(1)
            expect(handle.state.historicalReceiverData.get(BigInt(slot.epoch))).toEqual(
              priorHistory,
            )
            expect(handle.state.secretTree.leafNodes[leaf]?.application.secret).not.toEqual(
              retained?.secretTree.leafNodes[leaf]?.application.secret,
            )
          })
        }
        await expect(commitKeyRotation(adopted)).rejects.toBeInstanceOf(CommitAuthoringRefusedError)
      }
    } finally {
      await f.close()
    }
  })
}

for (const move of [
  'own proposal',
  'foreign proposal',
  'receive after evidence',
  'foreign proposal after reconstruction',
  'history eviction',
  'history eviction after reconstruction',
  'own sends after capture',
] as const) {
  test(`registry: ${move} after built-save`, async () => {
    const f = await authoringAccessFixture('registry', 'member', 'gated')
    try {
      gateRegistryMaintenance(f.fixture.registry).release()
      await drainRegistryMaintenance(f.access)
      gateRegistryMaintenance(f.fixture.registry)
      const send = async (payload: Uint8Array) => {
        const sealed = await f.access.seal(payload, { aad: new Uint8Array(), intent: 'ephemeral' })
        return sealed
      }
      let lastGeneration = -1
      if (move === 'own sends after capture') {
        await f.control().apply({ putOperations: [rotationIntent] }, 'intent')
        expect(
          (
            await f.port().prepareBuild(rotationIntent, async (host) => {
              const sent = await send(new Uint8Array([11]))
              lastGeneration = sent.generation
              expect(readMessageEpoch(sent.ciphertext)).toBe(BigInt(host.epoch))
              await f.remote.handle.decrypt({ message: sent.ciphertext })
              return { payload: host.commit, publishID: 'own-send', expectedHead: null }
            })
          ).kind,
        ).toBe('saved')
      } else expect((await f.owe()).kind).toBe('saved')
      const slot = (await f.control().load()).commitOnce
      if (slot === null) throw new Error('Missing slot')
      const source = (await f.access.read()).source
      const proof = {
        source,
        coverage: 'complete' as const,
        position: asLogPosition('000001'),
        payloadDigest: slot.payloadDigest,
      }
      await f.control().apply({ commitOnce: { ...slot, acceptedAs: proof.position } }, 'accepted')
      const expected = { ...(await f.access.read()).source, occurrence: proof }
      const write: AdoptionWrite = {
        mutationID: 'adopted',
        changes: {
          commitOnce: null,
          deleteOperations: [slot.opID],
          putOutcomes: [
            {
              id: crypto.randomUUID(),
              opID: slot.opID,
              at: Date.now(),
              kind: 'landed',
              position: proof.position,
            },
          ],
          putApplied: [
            {
              epoch: slot.epoch,
              digest: slot.digest,
              payloadDigest: slot.payloadDigest,
              sequenceID: proof.position,
              opID: slot.opID,
              removed: false,
            },
          ],
          cursor: { position: proof.position, epoch: slot.epoch + 1 },
        },
      }
      if (move === 'own proposal') {
        const prior = await f.stored()
        const bare = await f.restoreStored(prior.state)
        const proposal = await bare.proposeSelfRemoval()
        await f.remote.handle.processMessage({ message: proposal.frame })
        await f.rawSave(bare, prior.version)
        await expect(f.remote.handle.processMessage({ message: slot.payload })).rejects.toThrow(
          'Desired gen in the past',
        )
      } else if (move.startsWith('foreign proposal')) {
        const proposer = f.real.members[1]
        if (proposer === undefined) throw new Error('Missing proposer')
        const proposal = await proposer.handle.proposeSelfRemoval()
        const prior = await f.stored()
        const host = await f.restoreStored(prior.state)
        await host.processMessage({ message: proposal.frame })
        await f.rawSave(host, prior.version)
        if (move.endsWith('reconstruction')) await f.reconstruct()
      } else if (move.startsWith('history eviction')) {
        const prior = await f.stored()
        const host = await f.restoreStored(prior.state)
        expect(host.state.historicalReceiverData.size).toBeGreaterThan(0)
        host.state.historicalReceiverData.clear()
        await f.rawSave(host, prior.version)
        if (move.endsWith('reconstruction')) await f.reconstruct()
      } else if (move === 'own sends after capture') {
        const sent = await send(new Uint8Array([12]))
        expect(sent.generation).toBe(lastGeneration + 1)
        lastGeneration = sent.generation
        await f.remote.handle.decrypt({ message: sent.ciphertext })
        await f.remote.handle.processMessage({ message: slot.payload })
      } else {
        const message = await f.remote.handle.encrypt({ plaintext: new Uint8Array([42]) })
        expect(
          await f.access.receive([{ ciphertext: message, expectedAAD: new Uint8Array() }]),
        ).toMatchObject([{ kind: 'opened', payload: new Uint8Array([42]) }])
      }
      const before = await f.stored()
      const adopting = createControlAdoptionPort({ access: f.access, control: f.control() }).adopt(
        slot.journal,
        expected,
        write,
      )
      if (move === 'own proposal') {
        await expect(adopting).rejects.toMatchObject({ name: 'SavedControlCompatibilityError' })
        expect(await f.stored()).toEqual(before)
      } else {
        await expect(adopting).resolves.toBe('installed')
        const adopted = decodeClientState((await f.stored()).state)
        if (adopted === undefined) throw new Error('Missing adopted state')
        expect(adopted.unappliedProposals).toEqual({})
        if (move.startsWith('history eviction'))
          expect([...adopted.historicalReceiverData.keys()]).toEqual([BigInt(slot.epoch)])
        expect(adopted.keySchedule.epochAuthenticator).toEqual(
          decodeControlJournal(slot.journal).candidateAuthenticator,
        )
        if (move === 'own sends after capture') {
          const leaf = adopted.privatePath.leafIndex * 2
          const retained = adopted.historicalReceiverData.get(BigInt(slot.epoch))
          expect(retained?.secretTree).toEqual(decodeClientState(before.state)?.secretTree)
          expect(
            retained?.secretTree.leafNodes[leaf]?.application.generation,
          ).toBeGreaterThanOrEqual(lastGeneration + 1)
          const priorHistory = structuredClone(retained)
          gateRegistryMaintenance(f.fixture.registry).release()
          await drainRegistryMaintenance(f.access)
          const sent = await send(new Uint8Array([13]))
          expect(readMessageEpoch(sent.ciphertext)).toBe(BigInt(slot.epoch + 1))
          expect((await f.remote.handle.decrypt({ message: sent.ciphertext })).payload).toEqual(
            new Uint8Array([13]),
          )
          expect(registryLeaseSnapshot(f.access)?.own).toBe(sent.generation + 1)
          const after = decodeClientState((await f.stored()).state)
          expect(after?.historicalReceiverData.get(BigInt(slot.epoch))).toEqual(priorHistory)
          expect(after?.secretTree.leafNodes[leaf]?.application.secret).not.toEqual(
            retained?.secretTree.leafNodes[leaf]?.application.secret,
          )
        }
        let observed: GroupHandle | undefined
        registryFixtureObserveRestoredControl(f.fixture, (handle) => {
          observed = handle
        })
        await f.access.read()
        if (observed === undefined) throw new Error('Missing private restoration observation')
        await expect(commitKeyRotation(observed)).rejects.toBeInstanceOf(
          CommitAuthoringRefusedError,
        )
      }
    } finally {
      await f.close()
    }
  })
}

test('adoption caller without a callback keeps the exact version', async () => {
  const f = await authoringAccessFixture('transactional')
  try {
    await f.owe()
    const snapshot = await f.control().load()
    const source = await f.access.readControl(async ({ source }) => source)
    const expected = {
      ...source,
      stateVersion: source.stateVersion - 1,
      journal: new Uint8Array([1]),
    }
    expect(
      controlAdoptionAllowed(snapshot, source, { ...expected, stateVersion: source.stateVersion }),
    ).toBe(true)
    expect(controlAdoptionAllowed(snapshot, source, expected)).toBe(false)
    const { journal: _journal, ...nonJournal } = expected
    expect(
      controlAdoptionAllowed(snapshot, source, {
        ...nonJournal,
        stateVersion: source.stateVersion,
      }),
    ).toBe(true)
    expect(controlAdoptionAllowed(snapshot, source, nonJournal)).toBe(false)
    expect(
      controlAdoptionAllowed(snapshot, source, nonJournal, () => {
        throw new Error('Non-journal compatibility must not run')
      }),
    ).toBe(false)
  } finally {
    await f.close()
  }
})

test('registry ordinary destination refuses an incompatible saved candidate before work', async () => {
  const f = await authoringAccessFixture('registry')
  try {
    await f.owe()
    const slot = (await f.control().load()).commitOnce
    if (slot === null) throw new Error('Missing slot')
    const source = (await f.access.read()).source
    const proof = {
      source,
      coverage: 'complete' as const,
      position: asLogPosition('000001'),
      payloadDigest: slot.payloadDigest,
    }
    await f.control().apply({ commitOnce: { ...slot, acceptedAs: proof.position } }, 'accepted')
    const expected = { ...(await f.access.read()).source, occurrence: proof, journal: slot.journal }
    const prior = await f.stored()
    const bare = await f.restoreStored(prior.state)
    await bare.proposeSelfRemoval()
    await f.rawSave(bare, prior.version)
    let work = 0
    f.fixture.onPhase('work', () => {
      work++
    })
    const before = await f.stored()
    await expect(
      createControlAdoptionPort({ access: f.access, control: f.control() }).adopt(
        slot.journal,
        expected,
        {
          mutationID: 'moved-adoption',
          expected,
          changes: {
            commitOnce: null,
            putOutcomes: [
              {
                id: 'incompatible-final',
                opID: slot.opID,
                at: 1,
                kind: 'landed',
                position: proof.position,
              },
            ],
            putApplied: [
              {
                epoch: slot.epoch,
                digest: slot.digest,
                payloadDigest: slot.payloadDigest,
                sequenceID: proof.position,
                opID: slot.opID,
                removed: false,
              },
            ],
            cursor: { position: proof.position, epoch: slot.epoch + 1 },
          },
        },
      ),
    ).rejects.toMatchObject({ name: 'SavedControlCompatibilityError' })
    expect(work).toBe(0)
    expect(await f.stored()).toEqual(before)
  } finally {
    await f.close()
  }
})

testRegistryBackgroundWarmup('owed-commit')

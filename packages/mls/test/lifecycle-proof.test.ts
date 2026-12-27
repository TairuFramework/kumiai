import {
  authorityPath,
  type ControllerLog,
  canonicalBytes,
  createRemove,
  createReset,
  createRevoke,
  createRotate,
  deriveKeyMaterial,
  digestOf,
  epochHeads,
  isControllerLog,
  type SignedEvent,
  snapshotOf,
} from '@kokuin/controller'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import { normalizeDID } from '@kokuin/token'
import { ed25519 } from '@noble/curves/ed25519.js'
import { toB64U } from '@sozai/codec'
import { beforeAll, describe, expect, test, vi } from 'vitest'

import { readCapability } from '../src/capability.js'
import * as controllerLogModule from '../src/controller-log.js'
import { asControllerLog, foldChain, foldControllerLog } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import { verifyLeafCredential } from '../src/engine/authentication.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { foldEnvelope } from '../src/envelope-fold.js'
import { LeafBindingError, RevokeProofError } from '../src/errors.js'
import { HISTORY_HORIZON, historySize, proofSize } from '../src/history.js'
import { signLedgerEntry, type VerifiedLedgerEntry } from '../src/ledger.js'
import { authenticateLifecycleProof, verifyLifecycleProof } from '../src/lifecycle-proof.js'
import { effectOf } from '../src/member-root.js'
import * as registryModule from '../src/registry.js'
import { DEVICE_ENTRY_TYPE, type DeviceValue, registrySeed, revocationOf } from '../src/registry.js'
import { ROLE_ENTRY_TYPE } from '../src/roster.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import {
  denyEffects,
  revokeChain,
  rotateChain,
  snapshotForChain,
} from './fixtures/controller-chain.js'
import { buildEpoch, saturatedLog } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity } from './fixtures/device.js'
import {
  reconstructGroup as deriveGroup,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'
import {
  addMember,
  agent,
  bindingFor,
  controllerID,
  controllerSeed,
  enact,
  inception,
  lifecycleGroup,
  publish,
  rawEnact,
  trustedGrant,
} from './fixtures/lifecycle-ledger.js'
import { type RawAddParams, rawAdd, withoutHolderEvidence } from './fixtures/lifecycle-pipeline.js'

type AddUnevidencedParams = {
  group: RawAddParams['group']
  identity: RawAddParams['identity']
  binding: ControllerBinding
}

async function addUnevidenced({ group, identity, binding }: AddUnevidencedParams) {
  const added = await rawAdd({ group, identity, binding: withoutHolderEvidence(binding) })
  return {
    group: await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group,
      state: added.result.newState as EngineState,
    }),
  }
}

const target = (await agent(61)).id
const otherTarget = (await agent(71)).id

function chainRevoke(crit: boolean): SignedEvent {
  return {
    event: {
      t: 'rev',
      crit,
      g: 0,
      s: 1,
      p: digestOf(inception.event),
      i: controllerID,
      v: 1,
      x: target,
    },
    sigs: [],
  } as unknown as SignedEvent
}

async function revoke(log: Array<SignedEvent>, subject: string): Promise<SignedEvent> {
  return await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: log,
    subject,
  })
}

type ProofEntryParams = {
  issuer: string
  subject: string
  value: DeviceValue
}

function proofEntry({
  issuer,
  subject,
  value,
}: ProofEntryParams): VerifiedLedgerEntry<DeviceValue> {
  return {
    issuer,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: 'lifecycle-ledger',
      subject: value.proof == null ? subject : controllerID,
      value,
    },
  }
}

async function recordFirst() {
  const setup = await lifecycleGroup()
  const log = [inception, await revoke([inception], otherTarget)]
  const verified = proofEntry({
    issuer: setup.identity.id,
    subject: otherTarget,
    value: {
      effects: denyEffects(log.slice(1), otherTarget),
      removed: [],
      op: 'revoke',
      proof: asControllerLog(log.slice(1)),
      revoked: [{ did: otherTarget }],
    },
  })
  const token = await signLedgerEntry({ identity: setup.identity, entry: verified.entry })
  const { group } = await enact(setup.group, [token])
  return { ...setup, group, log }
}

describe('lifecycle envelope authority', () => {
  test.each(['register', 'add', 'label', 'revoke'] as const)('rejects unproven %s', async (op) => {
    const { group, identity } = await lifecycleGroup()
    const verified = proofEntry({
      issuer: identity.id,
      subject: target,
      value: {
        op,
        controller: controllerID,
        capability: 'manage',
      },
    })
    expect(
      (
        await foldEnvelope({
          tokens: fixtureLookup(),
          anchor: group.anchor,
          baseRoster: group.roster,
          baseRegistry: group.registry,
          baseHub: null,
          baseRemoved: new Set(),
          entries: [{ verified, entryID: 'entry' }],
          groupID: group.groupID,
          context: {
            controllerID,
            memberController: (did) => group.bindingOfDID(did)?.controller,
          },
        })
      ).ok,
    ).toBe(false)
  })

  test.each([ROLE_ENTRY_TYPE, 'kumiai.future'])('rejects reserved type %s', async (type) => {
    const { group, identity } = await lifecycleGroup()
    const verified = {
      issuer: identity.id,
      entry: { type, groupID: group.groupID, subject: target, value: 'admin' },
    }
    expect(
      (
        await foldEnvelope({
          tokens: fixtureLookup(),
          anchor: group.anchor,
          baseRoster: group.roster,
          baseRegistry: group.registry,
          baseHub: null,
          baseRemoved: new Set(),
          entries: [{ verified, entryID: 'entry' }],
          groupID: group.groupID,
          context: {
            controllerID,
            memberController: (did) => group.bindingOfDID(did)?.controller,
          },
        })
      ).ok,
    ).toBe(false)
  })

  test('uses current membership instead of a registry binding or signed controller issuer', async () => {
    const { group, identity } = await lifecycleGroup()
    for (const [issuer, expected] of [
      [identity.id, true],
      [target, false],
      [controllerID, false],
    ] as const) {
      const verified = {
        issuer,
        entry: { type: 'consumer.event', groupID: group.groupID, subject: target, value: 1 },
      }
      const result = await foldEnvelope({
        tokens: fixtureLookup(),
        anchor: group.anchor,
        baseRoster: group.roster,
        baseRegistry: group.registry,
        baseHub: null,
        baseRemoved: new Set(),
        entries: [{ verified, entryID: 'entry' }],
        groupID: group.groupID,
        context: {
          controllerID,
          memberController: (did) => group.bindingOfDID(did)?.controller,
        },
      })
      expect(result.ok).toBe(expected)
    }
  })
})

describe('authenticated proof attachment', () => {
  test('accepts a leafless revocation and returns its floor and deny effects', async () => {
    const { group, identity } = await lifecycleGroup()
    const log = [inception, await revoke([inception], target)]
    const effects = await verifyLifecycleProof({
      group,
      verified: proofEntry({
        issuer: identity.id,
        subject: target,
        value: {
          effects: denyEffects(log.slice(1), target),
          removed: [],
          op: 'revoke',
          proof: asControllerLog(log.slice(1)),
          revoked: [{ did: target }],
        },
      }),
    })
    expect(effects).toMatchObject({
      controller: controllerID,
      recordedLog: { chain: log, events: [] },
      genFloor: 0,
      timeFloor: 0,
      revoked: [{ did: target }],
      removed: [],
      removeLeafIndices: [],
    })
    expect(group.registry.devices.size).toBe(0)
  })

  test('requires a revocation event for the subject', async () => {
    const { group, identity } = await lifecycleGroup()
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects([], target),
            removed: [],
            op: 'revoke',
            proof: asControllerLog([]),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
  })

  test('rejects a proof for the wrong controller', async () => {
    const { group, identity } = await lifecycleGroup()
    const foreign = structuredClone(inception)
    foreign.event.i = 'did:kokuin:foreign'
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects([foreign], target),
            removed: [],
            op: 'revoke',
            controller: 'did:kokuin:foreign',
            proof: asControllerLog([foreign]),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'wrong-controller' })
  })

  test.each(['capability', 'signature', 'skip'] as const)(
    'rejects unauthenticated %s evidence',
    async (kind) => {
      const { group, identity } = await lifecycleGroup()
      const rev = await revoke([inception], target)
      let proof: Array<SignedEvent> = [inception, rev]
      if (kind === 'capability') {
        proof = [
          inception,
          {
            ...rev,
            event: { ...rev.event, capDigest: rememberToken('delegated-management') },
          } as SignedEvent,
        ]
      } else if (kind === 'signature') {
        proof = [inception, { ...rev, sigs: [] }]
      } else {
        const unknown = {
          ...rev,
          event: {
            v: rev.event.v,
            t: 'future' as never,
            i: rev.event.i,
            g: rev.event.g,
            s: rev.event.s,
            p: rev.event.p,
            crit: false,
          },
          sigs: [],
        } satisfies SignedEvent
        proof = [inception, unknown, rev]
        expect((await foldChain({ did: controllerID, chain: proof })).ok).toBe(true)
      }
      expect(isControllerLog(asControllerLog(proof))).toBe(kind !== 'capability')
      await expect(
        verifyLifecycleProof({
          group,
          verified: proofEntry({
            issuer: identity.id,
            subject: target,
            value: {
              effects: denyEffects(proof.slice(1), target),
              removed: [],
              op: 'revoke',
              proof: asControllerLog(proof.slice(1)),
              revoked: [{ did: target }],
            },
          }),
        }),
      ).rejects.toMatchObject({ detail: kind === 'capability' ? 'no-rev' : 'not-authority-signed' })
    },
  )

  test('rejects detached suffixes', async () => {
    const { group, identity } = await recordFirst()
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects([await revoke([inception], target)], target),
            removed: [],
            op: 'revoke',
            proof: asControllerLog([await revoke([inception], target)]),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'detached' })
  })

  test('requires a reset entry before a suffix can advance generation', async () => {
    const { group, identity } = await recordFirst()
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects([reset, await revoke([inception, reset], target)], target),
            removed: [],
            op: 'revoke',
            proof: asControllerLog([reset, await revoke([inception, reset], target)]),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'needs-reset' })
  })

  test('compares the declared effects with the tree-derived effects', async () => {
    const { group, identity } = await lifecycleGroup()
    const proof = [inception, await revoke([inception], target)]
    for (const revoked of [[], [{ did: otherTarget }], [{ did: target }, { did: target }]]) {
      await expect(
        verifyLifecycleProof({
          group,
          verified: proofEntry({
            issuer: identity.id,
            subject: target,
            value: {
              effects: denyEffects(proof.slice(1), target),
              removed: [],
              op: 'revoke',
              proof: asControllerLog(proof.slice(1)),
              revoked,
            },
          }),
        }),
      ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    }
  })

  test('rejects proof growth beyond the history horizon', async () => {
    const { group, identity } = await lifecycleGroup()
    const rotation = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: inception.event,
      snapshot: await snapshotForChain(controllerID, [inception]),
      seal: '界'.repeat(Math.ceil(HISTORY_HORIZON / 3)),
    })
    const proof = [inception, rotation, await revoke([inception, rotation], target)]
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects(proof.slice(1), target),
            removed: [],
            op: 'revoke',
            proof: asControllerLog(proof.slice(1)),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'too-large' })
  })

  test('a seeded group requires reset before a re-parented revoke', async () => {
    const { group, identity } = await lifecycleGroup()
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    const log = [inception, reset, await revoke([inception, reset], target)]
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects(log.slice(1), target),
            removed: [],
            op: 'revoke',
            proof: asControllerLog(log.slice(1)),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'needs-reset' })
  })

  test('allows a first revoke re-parented on a recorded reset', async () => {
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    const prefix = [inception, reset]
    const { group, identity } = await lifecycleGroup(prefix, asControllerLog(prefix))
    const rev = await revoke(prefix, target)
    const effects = await verifyLifecycleProof({
      group,
      verified: proofEntry({
        issuer: identity.id,
        subject: target,
        value: {
          effects: denyEffects([rev], target),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([rev]),
          revoked: [{ did: target }],
        },
      }),
    })
    expect(effects).toEqual({
      controller: controllerID,
      recordedLog: { chain: [...prefix, rev], events: [] },
      genFloor: 1,
      timeFloor: 0,
      revoked: [{ did: target }],
      removed: [],
      removeLeafIndices: [],
    })
  })
})

describe('recorded log replay', () => {
  describe('long signed suffix', async () => {
    const firstLog = [inception, await revoke([inception], otherTarget)]
    let log: Array<SignedEvent>

    beforeAll(async () => {
      log = [...firstLog]
      for (let index = 0; index < 50; index++) {
        const prior = log.at(-1)
        if (prior == null) throw new Error('Missing rotation head')
        log.push(
          await rotateChain({ seed: controllerSeed, profile: 0, did: controllerID, chain: log }),
        )
      }
      log.push(await revoke(log, target))
    })

    test.each(['receive', 'derivation', 'restore', 'Welcome'] as const)(
      'appends a 51-event suffix identically on %s',
      async (path) => {
        const initial = await lifecycleGroup()
        const second = await agent(51)
        const members = await addMember({
          group: initial.group,
          identity: second,
          binding: await bindingFor({ identity: second }),
        })
        const firstToken = await signLedgerEntry({
          identity: initial.identity,
          entry: proofEntry({
            issuer: initial.identity.id,
            subject: otherTarget,
            value: {
              effects: denyEffects(firstLog.slice(1), otherTarget),
              removed: [],
              op: 'revoke',
              proof: asControllerLog(firstLog.slice(1)),
              revoked: [{ did: otherTarget }],
            },
          }).entry,
        })
        const first = await enact(members.group, [firstToken])
        publish(initial.tokens, [firstToken])
        await members.joined.processMessage({
          resolveCarriedTokens: async () => fixtureCarriedTokens(first.message),
          message: first.message,
        })
        const proofSuffix = log.slice(2)
        expect(proofSuffix).toHaveLength(51)
        const secondToken = await signLedgerEntry({
          identity: initial.identity,
          entry: proofEntry({
            issuer: initial.identity.id,
            subject: target,
            value: {
              effects: denyEffects(proofSuffix, target),
              removed: [],
              op: 'revoke',
              proof: asControllerLog(proofSuffix),
              revoked: [{ did: target }],
            },
          }).entry,
        })
        const live = await enact(first.group, [secondToken])
        publish(initial.tokens, [secondToken])
        expect(live.group.registry.controllers.get(controllerID)?.recordedLog).toEqual({
          chain: log,
          events: [],
        })
        expect(revocationOf({ group: live.group, did: target })).toEqual({
          controller: controllerID,
          proofRef: { chainIndex: 52 },
        })
        if (path === 'receive') {
          await members.joined.processMessage({
            resolveCarriedTokens: async () => fixtureCarriedTokens(live.message),
            message: live.message,
          })
          expect(members.joined.registry).toEqual(live.group.registry)
        } else if (path === 'derivation') {
          expect(
            (
              await deriveGroup({
                capabilityTokens: [...fixtureLookup().held.values()],
                group: live.group,
                state: engineState(live.group) as EngineState,
              })
            ).registry,
          ).toEqual(live.group.registry)
        } else if (path === 'restore') {
          const restored = await restoreFromState({
            state: engineState(live.group),
            credential: live.group.credential,
            ledgerEntries: live.group.ledgerTokens,
          })
          expect(restored.registry).toEqual(live.group.registry)
        } else {
          const newcomer = await agent(81)
          const welcome = await addMember({
            group: live.group,
            identity: newcomer,
            binding: await bindingFor({ identity: newcomer }),
          })
          expect(welcome.joined.registry).toEqual(live.group.registry)
          expect(welcome.joined.currentDenySet()).toEqual(new Set([otherTarget, target]))
        }
        expect(first.group.registry.devices.has(target)).toBe(false)
      },
      120_000,
    )
  })

  test('an attached suffix proves the next denial', async () => {
    const { group, identity } = await lifecycleGroup()
    const log = [inception, await revoke([inception], otherTarget)]
    log.push(await revoke(log, target))
    const token = await signLedgerEntry({
      identity,
      entry: proofEntry({
        issuer: identity.id,
        subject: otherTarget,
        value: {
          effects: denyEffects(log.slice(1, 2), otherTarget),
          removed: [],
          op: 'revoke',
          proof: asControllerLog(log.slice(1, 2)),
          revoked: [{ did: otherTarget }],
        },
      }).entry,
    })
    const recorded = await enact(group, [token])
    const effects = await verifyLifecycleProof({
      group: recorded.group,
      verified: proofEntry({
        issuer: identity.id,
        subject: target,
        value: {
          effects: denyEffects(log.slice(2), target),
          removed: [],
          op: 'revoke',
          proof: asControllerLog(log.slice(2)),
          revoked: [{ did: target }],
        },
      }),
    })
    expect(effects.recordedLog).toEqual({ chain: log, events: [] })
    expect(effects.recordedLog.chain).toHaveLength(3)
  })

  test('un-revoke and ordinary rotation preserve the permanent ledger deny set', async () => {
    const { group, identity, log } = await recordFirst()
    const prior = log.at(-1)
    if (prior == null) throw new Error('Missing controller head')
    const rotation = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: prior.event,
      snapshot: { ...(await snapshotForChain(controllerID, log)), deny: [] },
    })
    const nextLog = [...log, rotation]
    nextLog.push(await revoke(nextLog, target))
    const token = await signLedgerEntry({
      identity,
      entry: proofEntry({
        issuer: identity.id,
        subject: target,
        value: {
          effects: denyEffects(nextLog.slice(2), target),
          removed: [],
          op: 'revoke',
          proof: asControllerLog(nextLog.slice(2)),
          revoked: [{ did: target }],
        },
      }).entry,
    })
    const next = await enact(group, [token])
    expect(next.group.registry.devices.get(otherTarget)?.status).toBe('revoked')
    expect(next.group.currentDenySet().has(normalizeDID(otherTarget))).toBe(true)
    expect(revocationOf({ group: next.group, did: otherTarget })).toEqual({
      controller: controllerID,
      proofRef: { chainIndex: 1 },
    })
    expect(next.group.registry.controllers.get(controllerID)?.genFloor).toBe(0)
    const binding = group.bindingOfDID(identity.id)
    if (binding?.capabilityDigest == null) throw new Error('Missing leaf capability')
    expect(readCapability(fixtureToken(binding.capabilityDigest)).payload.iss).toBe(controllerID)
  })
})

describe('live effect derivation', () => {
  test('revoking a trusted issuer includes unevidenced children and their exact pre-commit leaf indices', async () => {
    const initial = await lifecycleGroup()
    const trusted = await agent(51)
    const withTrusted = await addMember({
      group: initial.group,
      identity: trusted,
      binding: await bindingFor({ identity: trusted }),
    })
    const child = await agent(61)
    const binding = await bindingFor({
      identity: child,
      prefix: [inception],
      issuer: {
        identity: trusted,
        parent: await trustedGrant(trusted),
      },
    })
    const withChild = await addUnevidenced({ group: withTrusted.group, identity: child, binding })
    const revoked = [{ did: trusted.id }, { did: child.id, cascadedFrom: trusted.id }]
    const verified = proofEntry({
      issuer: initial.identity.id,
      subject: trusted.id,
      value: {
        effects: denyEffects([await revoke([inception], trusted.id)], trusted.id),
        removed: [],
        op: 'revoke',
        proof: asControllerLog([await revoke([inception], trusted.id)]),
        revoked,
      },
    })
    const effects = await verifyLifecycleProof({ group: withChild.group, verified })
    expect(effects.revoked).toEqual(revoked)
    expect(effects.removeLeafIndices).toEqual([1, 2])
    await expect(
      verifyLifecycleProof({
        group: withChild.group,
        verified: {
          ...verified,
          entry: {
            ...verified.entry,
            value: { ...verified.entry.value, revoked: [{ did: trusted.id }] },
          },
        },
      }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
  })

  test('reset replaces the recorded chain, raises floors and survives replay without its old tree', async () => {
    const { group, identity } = await recordFirst()
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    const verified = proofEntry({
      issuer: identity.id,
      subject: controllerID,
      value: {
        effects: [],
        removed: [],
        op: 'reset',
        proof: asControllerLog([inception, reset]),
        revoked: [{ did: identity.id }],
      },
    })
    const effects = await verifyLifecycleProof({ group, verified })
    expect(effects.removeLeafIndices).toEqual([0])
    expect(effects.genFloor).toBe(1)
    const token = await signLedgerEntry({ identity, entry: verified.entry })
    const replay = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group,
      state: engineState(group) as EngineState,
    })
    await replay.applyLedgerEntries([token])
    expect(replay.registry.controllers.get(controllerID)).toMatchObject({
      recordedLog: { chain: [inception, reset], events: [] },
      genFloor: 1,
      timeFloor: 0,
    })
    expect(revocationOf({ group: replay, did: identity.id })).toEqual({
      controller: controllerID,
      proofRef: { snapshot: 1 },
      reason: 'reset',
    })
    expect(revocationOf({ group: replay, did: otherTarget })).toEqual({
      controller: controllerID,
      proofRef: { chainIndex: 1 },
    })
    await expect(
      verifyLifecycleProof({
        group: replay,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects([await revoke([inception], target)], target),
            removed: [],
            op: 'revoke',
            proof: asControllerLog([await revoke([inception], target)]),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'generation-floor' })
    const restored = await restoreFromState({
      state: engineState(replay),
      credential: replay.credential,
      ledgerEntries: replay.ledgerTokens,
    })
    expect(restored.registry).toEqual(replay.registry)
  })

  test('clock raises only to authenticated pre-commit tree time', async () => {
    const { group, identity } = await lifecycleGroup()
    const binding = group.bindingOfDID(identity.id)
    if (binding?.capabilityDigest == null) throw new Error('Missing leaf capability')
    const time = readCapability(fixtureToken(binding.capabilityDigest)).payload.iat
    const effects = await verifyLifecycleProof({
      group,
      verified: proofEntry({
        issuer: identity.id,
        subject: controllerID,
        value: { op: 'clock', time },
      }),
    })
    expect(effects.timeFloor).toBe(time)
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: identity.id,
          subject: controllerID,
          value: { op: 'clock', time: time + 1 },
        }),
      }),
    ).rejects.toThrow()
  })
})

describe('proof boundary cases', () => {
  test('a throwing ledger apply leaves the handle usable and unchanged', async () => {
    const { group, identity } = await lifecycleGroup()
    const [seed] = structuredClone(group.ledger)
    if (seed == null) throw new Error('Missing seed')
    expect(seed.verified.entry.value).toMatchObject({ op: 'seed' })
    expect(group.ledgerTokens).toEqual([seed.token])
    const clock = await signLedgerEntry({
      identity,
      entry: proofEntry({
        issuer: identity.id,
        subject: controllerID,
        value: { op: 'clock', time: 100 },
      }).entry,
    })
    const registry = group.registry
    const roster = group.roster
    const failure = new Error('Control fold failed')
    const fold = vi.spyOn(registryModule, 'foldControl').mockImplementationOnce(() => {
      throw failure
    })
    try {
      await expect(group.applyLedgerEntries([clock])).rejects.toBe(failure)
    } finally {
      fold.mockRestore()
    }
    expect(group.ledgerTokens).toEqual([seed.token])
    expect(group.ledger).toEqual([seed])
    expect(group.registry).toEqual(registry)
    expect(group.roster).toEqual(roster)
    await expect(group.applyLedgerEntries([])).resolves.toEqual([])
    expect(
      (
        await deriveGroup({
          capabilityTokens: [...fixtureLookup().held.values()],
          group,
          state: engineState(group) as EngineState,
        })
      ).registry,
    ).toEqual(registry)
    const honest = await enact(group, [clock])
    expect(honest.group.registry.controllers.get(controllerID)?.timeFloor).toBe(100)
  })

  test.each([false, true])(
    'leaf verification refuses unsigned chain revokes with crit=%s',
    async (crit) => {
      const identity = await agent(41)
      const binding = await bindingFor({ identity })
      const verifying = verifyLeafCredential({
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        },
        credential: makeMLSCredential({
          identity,
          controller: {
            ...binding,
            head: fixtureHead([inception, { ...chainRevoke(crit), sigs: [] }]),
          },
        }),
        signaturePublicKey: identity.writeKey.publicKey,
      })
      await expect(verifying).rejects.toBeInstanceOf(LeafBindingError)
      await expect(verifying).rejects.toMatchObject({ detail: 'controller-mismatch' })
    },
  )

  test('leaf verification refuses a signed non-reset rotate without a snapshot', async () => {
    const identity = await agent(41)
    const binding = await bindingFor({ identity })
    const rotation = await rotateChain({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      chain: [inception],
    })
    const event: SignedEvent['event'] & { m?: unknown; d?: unknown } = { ...rotation.event }
    delete event.m
    delete event.d
    const sigs = [
      toB64U(
        ed25519.sign(
          canonicalBytes(event),
          deriveKeyMaterial({
            seed: controllerSeed,
            path: authorityPath({ profile: 0, gen: 0, seq: 1 }),
            alg: 'EdDSA',
          }),
        ),
      ),
    ]
    const verifying = verifyLeafCredential({
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      },
      credential: makeMLSCredential({
        identity,
        controller: { ...binding, head: fixtureHead([inception, { event, sigs }]) },
      }),
      signaturePublicKey: identity.writeKey.publicKey,
    })
    await expect(verifying).rejects.toBeInstanceOf(LeafBindingError)
    await expect(verifying).rejects.toMatchObject({ detail: 'controller-mismatch' })
  })

  test('an empty first proof has no revocation', async () => {
    const { group, identity } = await lifecycleGroup()
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects([], target),
            removed: [],
            op: 'revoke',
            proof: asControllerLog([]),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
  })

  test('a later full chain cannot substitute for an attached suffix', async () => {
    const { group, identity, log } = await recordFirst()
    const full = [...log, await revoke(log, target)]
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects(full, target),
            removed: [],
            op: 'revoke',
            proof: asControllerLog(full),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'detached' })
  })

  test('a second reset to the same generation cannot raise its floor', async () => {
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    const { group, identity } = await lifecycleGroup([inception, reset])
    const entry = proofEntry({
      issuer: identity.id,
      subject: controllerID,
      value: {
        effects: [],
        removed: [],
        op: 'reset',
        proof: asControllerLog([inception, reset]),
        revoked: [],
      },
    })
    const token = await signLedgerEntry({ identity, entry: entry.entry })
    const recorded = await enact(group, [token])
    await expect(
      verifyLifecycleProof({ group: recorded.group, verified: entry }),
    ).rejects.toMatchObject({
      detail: 'generation-floor',
    })
  })

  test('an absent issuer cannot publish a valid controller proof', async () => {
    const { group } = await lifecycleGroup()
    await expect(
      verifyLifecycleProof({
        group,
        verified: proofEntry({
          issuer: target,
          subject: otherTarget,
          value: {
            effects: denyEffects([await revoke([inception], otherTarget)], otherTarget),
            removed: [],
            op: 'revoke',
            proof: asControllerLog([await revoke([inception], otherTarget)]),
            revoked: [{ did: otherTarget }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'wrong-controller' })
  })

  test('a shrinking proof remains possible when the pre-commit history exceeds the horizon', async () => {
    const { group, identity } = await lifecycleGroup()
    const rotation = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: inception.event,
      snapshot: await snapshotForChain(controllerID, [inception]),
      seal: '界'.repeat(Math.ceil(HISTORY_HORIZON / 3)),
    })
    const device = await agent(61)
    const members = await addMember({
      group,
      identity: device,
      binding: await bindingFor({ identity: device, prefix: [inception, rotation] }),
    })
    const effects = await verifyLifecycleProof({
      group: members.group,
      verified: proofEntry({
        issuer: identity.id,
        subject: device.id,
        value: {
          effects: denyEffects([await revoke([inception], device.id)], device.id),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([await revoke([inception], device.id)]),
          revoked: [{ did: device.id }],
        },
      }),
    })
    expect(effects.removeLeafIndices).toEqual([1])
  })

  test('rotation preserves a previously issued leaf grant', async () => {
    const { group, identity } = await lifecycleGroup()
    const binding = await bindingFor({ identity })
    const rotation = await rotateChain({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      chain: [inception],
    })
    await expect(
      verifyLeafCredential({
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        },
        credential: makeMLSCredential({
          identity,
          controller: {
            ...binding,
            head: fixtureHead([inception, rotation]),
          },
        }),
        signaturePublicKey: identity.writeKey.publicKey,
      }),
    ).resolves.toBeUndefined()
    expect(group.registry.devices.size).toBe(0)
  })

  test('reset cascades from an old trusted leaf to an unevidenced child with a newer prefix', async () => {
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    const current = [inception, reset]
    const { group, identity } = await lifecycleGroup(current)
    const trusted = await agent(51)
    const withTrusted = await addMember({
      group,
      identity: trusted,
      binding: await bindingFor({ identity: trusted }),
    })
    const child = await agent(61)
    const withChild = await addUnevidenced({
      group: withTrusted.group,
      identity: child,
      binding: await bindingFor({
        identity: child,
        prefix: current,
        issuer: {
          identity: trusted,
          parent: await trustedGrant(trusted, current),
        },
      }),
    })
    const effects = await verifyLifecycleProof({
      group: withChild.group,
      verified: proofEntry({
        issuer: identity.id,
        subject: controllerID,
        value: {
          effects: [],
          removed: [],
          op: 'reset',
          proof: asControllerLog(current),
          revoked: [{ did: trusted.id }, { did: child.id, cascadedFrom: trusted.id }],
        },
      }),
    })
    expect(effects.genFloor).toBe(1)
    expect(effects.revoked).toEqual([
      { did: trusted.id },
      { did: child.id, cascadedFrom: trusted.id },
    ])
    expect(effects.removeLeafIndices).toEqual([1, 2])
    const token = await signLedgerEntry({
      identity,
      entry: proofEntry({
        issuer: identity.id,
        subject: controllerID,
        value: {
          effects: [],
          removed: [],
          op: 'reset',
          proof: asControllerLog(current),
          revoked: effects.revoked,
        },
      }).entry,
    })
    const replay = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: withChild.group,
      state: engineState(withChild.group) as EngineState,
    })
    await replay.applyLedgerEntries([token])
    expect(revocationOf({ group: replay, did: child.id })).toEqual({
      controller: controllerID,
      proofRef: { snapshot: 1 },
      reason: 'reset',
      cascadedFrom: trusted.id,
    })
  })

  test('reset and clock floors replay identically through restore, derived handles and Welcome', async () => {
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    const prefix = [inception, reset]
    const { group, identity } = await lifecycleGroup(prefix)
    const resetToken = await signLedgerEntry({
      identity,
      entry: proofEntry({
        issuer: identity.id,
        subject: controllerID,
        value: {
          effects: [],
          removed: [],
          op: 'reset',
          proof: asControllerLog(prefix),
          revoked: [],
        },
      }).entry,
    })
    const resetGroup = await enact(group, [resetToken])
    const binding = resetGroup.group.bindingOfDID(identity.id)
    if (binding?.capabilityDigest == null) throw new Error('Missing leaf capability')
    const time = readCapability(fixtureToken(binding.capabilityDigest)).payload.iat
    const clock = await signLedgerEntry({
      identity,
      entry: proofEntry({
        issuer: identity.id,
        subject: controllerID,
        value: { op: 'clock', time },
      }).entry,
    })
    const live = await enact(resetGroup.group, [clock])
    const restored = await restoreFromState({
      state: engineState(live.group),
      credential: live.group.credential,
      ledgerEntries: live.group.ledgerTokens,
    })
    const newcomer = await agent(81)
    const welcome = await addMember({
      group: live.group,
      identity: newcomer,
      binding: await bindingFor({ identity: newcomer, prefix }),
    })
    expect(restored.registry).toEqual(live.group.registry)
    expect(
      (
        await deriveGroup({
          capabilityTokens: [...fixtureLookup().held.values()],
          group: live.group,
          state: engineState(live.group) as EngineState,
        })
      ).registry,
    ).toEqual(live.group.registry)
    expect(welcome.joined.registry).toEqual(live.group.registry)
    expect(welcome.joined.registry.controllers.get(controllerID)).toMatchObject({
      genFloor: 1,
      timeFloor: time,
    })
  })
})

describe('lifecycle ledger pipeline', () => {
  test('author and receiver use pre-commit membership for consumer entries', async () => {
    const { group, identity, tokens } = await lifecycleGroup()
    const recipient = await agent(51)
    const members = await addMember({
      group,
      identity: recipient,
      binding: await bindingFor({ identity: recipient }),
    })
    const token = await signLedgerEntry({
      identity,
      entry: {
        type: 'consumer.event',
        groupID: group.groupID,
        subject: target,
        value: 'accepted',
      },
    })
    const result = await enact(members.group, [token])
    publish(tokens, [token])
    await members.joined.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(result.message),
      message: result.message,
    })
    expect(members.joined.ledgerTokens).toEqual([...group.ledgerTokens, token])
    expect(members.joined.registry).toEqual(result.group.registry)
    const absentToken = await signLedgerEntry({
      identity: await agent(61),
      entry: {
        type: 'consumer.event',
        groupID: group.groupID,
        subject: target,
        value: 'absent issuer',
      },
    })
    await expect(enact(result.group, [absentToken])).rejects.toThrow(/no pre-commit/)
  })

  test('declared effects mismatch rejects before authoring or receiving despite an accepting caller policy', async () => {
    const { group, identity, tokens } = await lifecycleGroup()
    const recipient = await agent(51)
    const members = await addMember({
      group,
      identity: recipient,
      binding: await bindingFor({ identity: recipient }),
    })
    const [seed] = structuredClone(members.joined.ledger)
    if (seed == null) throw new Error('Missing seed')
    expect(seed.verified.entry.value).toMatchObject({ op: 'seed' })
    expect(members.joined.ledgerTokens).toEqual([seed.token])
    const token = await signLedgerEntry({
      identity,
      entry: proofEntry({
        issuer: identity.id,
        subject: target,
        value: {
          effects: denyEffects([await revoke([inception], target)], target),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([await revoke([inception], target)]),
          revoked: [{ did: otherTarget }],
        },
      }).entry,
    })
    await expect(enact(members.group, [token])).rejects.toMatchObject({
      detail: 'effects-mismatch',
    })
    publish(tokens, [token])
    const message = await rawEnact(members.group, [token])
    const epoch = members.joined.epoch
    const before = members.joined.registry
    await expect(members.joined.processMessage({ message })).rejects.toThrow()
    expect(members.joined.epoch).toBe(epoch)
    expect(members.joined.registry).toBe(before)
    expect(members.joined.ledgerTokens).toEqual([seed.token])
    expect(members.joined.ledger).toEqual([seed])
  })

  test('the receiver rejects a lifecycle register even if its self-attestation would otherwise pass', async () => {
    const { group, identity, tokens } = await lifecycleGroup()
    const recipient = await agent(51)
    const members = await addMember({
      group,
      identity: recipient,
      binding: await bindingFor({ identity: recipient }),
    })
    const token = await signLedgerEntry({
      identity,
      entry: proofEntry({
        issuer: identity.id,
        subject: identity.id,
        value: {
          op: 'register',
          controller: controllerID,
        },
      }).entry,
    })
    publish(tokens, [token])
    const message = await rawEnact(members.group, [token])
    await expect(members.joined.processMessage({ message })).rejects.toThrow()
    expect(members.joined.registry.devices.size).toBe(0)
  })

  test('proof growth includes all previously recorded ledger history', async () => {
    const { group, identity } = await lifecycleGroup()
    const emptyRotation = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: inception.event,
      snapshot: await snapshotForChain(controllerID, [inception]),
      seal: '',
    })
    const probe = [inception, emptyRotation, await revoke([inception, emptyRotation], otherTarget)]
    const before = historySize({
      tree: group.members(),
      entries: group.ledger.map(({ verified }) => verified),
    })
    const padding = HISTORY_HORIZON - before - proofSize(asControllerLog(probe.slice(1)))
    const rotation = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: inception.event,
      snapshot: await snapshotForChain(controllerID, [inception]),
      seal: 'a'.repeat(padding),
    })
    const log = [inception, rotation, await revoke([inception, rotation], otherTarget)]
    expect(before + proofSize(asControllerLog(log.slice(1)))).toBe(HISTORY_HORIZON)
    const token = await signLedgerEntry({
      identity,
      entry: proofEntry({
        issuer: identity.id,
        subject: otherTarget,
        value: {
          effects: denyEffects(log.slice(1), otherTarget),
          removed: [],
          op: 'revoke',
          proof: asControllerLog(log.slice(1)),
          revoked: [{ did: otherTarget }],
        },
      }).entry,
    })
    const recorded = await enact(group, [token])
    expect(
      historySize({
        tree: recorded.group.members(),
        entries: recorded.group.ledger.map(({ verified }) => verified),
      }),
    ).toBe(HISTORY_HORIZON)
    const prior = log.at(-1)
    if (prior == null) throw new Error('Missing controller head')
    const next = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: prior.event,
      snapshot: await snapshotForChain(controllerID, log),
      seal: '',
    })
    const suffix = [next, await revoke([...log, next], target)]
    expect(
      historySize({
        tree: recorded.group.members(),
        entries: recorded.group.ledger.map(({ verified }) => verified),
      }) + proofSize(asControllerLog(suffix)),
    ).toBeGreaterThan(HISTORY_HORIZON)
    await expect(
      verifyLifecycleProof({
        group: recorded.group,
        verified: proofEntry({
          issuer: identity.id,
          subject: target,
          value: {
            effects: denyEffects(suffix, target),
            removed: [],
            op: 'revoke',
            proof: asControllerLog(suffix),
            revoked: [{ did: target }],
          },
        }),
      }),
    ).rejects.toMatchObject({ detail: 'too-large' })
  })
})

describe('deny-gaining rotate proofs', () => {
  type AuthenticateParams = {
    proof: Array<SignedEvent>
    subject?: string
    floor?: number
  }

  async function authenticate({ proof, subject = target, floor = 0 }: AuthenticateParams) {
    const registry = registrySeed()
    return authenticateLifecycleProof({
      controllerID,
      verified: proofEntry({
        issuer: (await agent(41)).id,
        subject,
        value: {
          effects: denyEffects(floor === 0 ? proof : proof.slice(-1), subject),
          removed: [],
          op: 'revoke',
          proof: asControllerLog(floor === 0 ? proof : proof.slice(-1)),
        },
      }),
      registry: {
        ...registry,
        controllers: new Map([
          [
            controllerID,
            {
              ...registryModule.controllerProjection(),
              genFloor: floor,
              ...(floor === 0
                ? {}
                : {
                    recordedLog: asControllerLog([
                      inception,
                      await createReset({ seed: controllerSeed, profile: 0, gen: floor }),
                    ]),
                  }),
            },
          ],
        ]),
      },
    })
  }

  test('authenticates a deny gain at its rotate position', async () => {
    const chain: Array<SignedEvent> = [inception]
    chain.push(
      await revokeChain({
        seed: controllerSeed,
        profile: 0,
        did: controllerID,
        chain,
        subject: target,
      }),
    )
    expect((await authenticate({ proof: chain })).recordedLog.chain).toEqual(chain)
  })

  test('a plain rotate does not prove a revoke', async () => {
    const chain: Array<SignedEvent> = [inception]
    chain.push(await rotateChain({ seed: controllerSeed, profile: 0, did: controllerID, chain }))
    await expect(async () => await authenticate({ proof: chain })).rejects.toThrow(
      expect.objectContaining({ detail: 'effects-mismatch' }),
    )
  })

  test('a later rotate retaining a denial keeps the gain position', async () => {
    const chain: Array<SignedEvent> = [inception]
    chain.push(
      await revokeChain({
        seed: controllerSeed,
        profile: 0,
        did: controllerID,
        chain,
        subject: target,
      }),
    )
    chain.push(await rotateChain({ seed: controllerSeed, profile: 0, did: controllerID, chain }))
    expect((await authenticate({ proof: chain })).recordedLog.chain).toEqual(chain)
  })

  test('re-revoking after a blind reset proves a new gain above the floor', async () => {
    const chain: Array<SignedEvent> = [inception]
    chain.push(
      await revokeChain({
        seed: controllerSeed,
        profile: 0,
        did: controllerID,
        chain,
        subject: target,
      }),
    )
    chain.push(await createReset({ seed: controllerSeed, profile: 0, gen: 1 }))
    chain.push(
      await revokeChain({
        seed: controllerSeed,
        profile: 0,
        did: controllerID,
        chain,
        subject: target,
      }),
    )
    expect(
      (await authenticate({ proof: chain, subject: target, floor: 1 })).recordedLog.chain,
    ).toHaveLength(3)
  })

  test('normalises a denial written as a peer DID long form', async () => {
    const peer = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(89) })
    if (peer.longForm == null) throw new Error('Missing peer long form')
    expect(peer.longForm).not.toBe(normalizeDID(peer.id))
    const chain: Array<SignedEvent> = [inception]
    chain.push(
      await revokeChain({
        seed: controllerSeed,
        profile: 0,
        did: controllerID,
        chain,
        subject: peer.longForm,
      }),
    )
    expect(
      (await authenticate({ proof: chain, subject: normalizeDID(peer.id) })).recordedLog.chain,
    ).toHaveLength(1 + 1)
  })

  test.each([false, true])('rejects malformed chain revoke proofs with crit=%s', async (crit) => {
    expect(isControllerLog(asControllerLog([inception, chainRevoke(crit)]))).toBe(false)
    await expect(
      async () => await authenticate({ proof: [inception, chainRevoke(crit)] }),
    ).rejects.toThrow(expect.objectContaining({ detail: 'no-rev' }))
  })

  test('a reset carrying a denial cannot prove a revoke without recorded history', async () => {
    const reset = await createReset({
      seed: controllerSeed,
      profile: 0,
      gen: 1,
      snapshot: { members: [], deny: [target] },
    })
    await expect(async () => await authenticate({ proof: [inception, reset] })).rejects.toThrow(
      expect.objectContaining({ detail: 'needs-reset' }),
    )
  })
})

describe('controller-log deny proofs', () => {
  async function fixture() {
    const f = await buildEpoch({ members: 2 })
    const setup = await lifecycleGroup(f.log.chain, f.log)
    const author = f.members[0]
    const other = f.members[1]
    if (author == null || other == null) throw new Error('Missing member')
    const rev = await createRevoke({
      did: f.did,
      head: f.head,
      parents: await epochHeads({ did: f.did, log: f.log }),
      signer: { member: author },
      target,
    })
    const claim = { kind: 'deny' as const, did: target, ref: { event: digestOf(rev.event) } }
    const value: DeviceValue = {
      op: 'revoke',
      proof: { chain: [], events: [rev] },
      effects: [claim],
      revoked: [{ did: target }],
      removed: [],
    }
    const entry = proofEntry({ issuer: setup.identity.id, subject: f.did, value })
    return { ...f, ...setup, author, other, rev, claim, value, entry }
  }

  test('member rev of an edge DID is a valid deny proof', async () => {
    const f = await fixture()
    const result = await verifyLifecycleProof({ group: f.group, verified: f.entry })
    expect(result.revoked).toEqual([{ did: target }])
    const registry = await registryModule.registryApply({
      tokens: fixtureLookup(),
      verified: f.entry,
      state: f.group.registry,
      controllerID: f.did,
    })
    expect(registry.devices.get(target)).toEqual({
      controller: f.did,
      status: 'revoked',
      proofRef: { event: digestOf(f.rev.event) },
    })
  })

  test('root-rotate deny is proved by chain index', async () => {
    const { group, identity } = await lifecycleGroup()
    const rev = await revoke([inception], target)
    const entry = proofEntry({
      issuer: identity.id,
      subject: controllerID,
      value: {
        op: 'revoke',
        proof: { chain: [rev], events: [] },
        effects: [{ kind: 'deny', did: target, ref: { chainIndex: 1 } }],
        revoked: [{ did: target }],
        removed: [],
      },
    })
    await expect(verifyLifecycleProof({ group, verified: entry })).resolves.toMatchObject({
      revoked: [{ did: target }],
    })
  })

  test('deny claim whose ref names an unrelated applied event is refused', async () => {
    const f = await fixture()
    f.value.effects = [{ ...f.claim, ref: { event: f.author.add } }]
    await expect(verifyLifecycleProof({ group: f.group, verified: f.entry })).rejects.toMatchObject(
      {
        detail: 'effects-mismatch',
      },
    )
  })

  test('undeclared effect in the delta is refused', async () => {
    const f = await fixture()
    const log = { chain: f.log.chain, events: [...f.log.events, f.rev] }
    const folded = await foldControllerLog({ did: f.did, log })
    if (!folded.ok) throw new Error(folded.reason)
    const second = await createRevoke({
      did: f.did,
      head: folded.head,
      parents: await epochHeads({ did: f.did, log: log }),
      signer: { member: f.other },
      target: otherTarget,
    })
    f.value.proof = { chain: [], events: [f.rev, second] }
    await expect(verifyLifecycleProof({ group: f.group, verified: f.entry })).rejects.toMatchObject(
      {
        detail: 'effects-mismatch',
      },
    )
  })

  test("revoke from a removed member's concurrent rev is refused", async () => {
    const f = await fixture()
    const rmv = await createRemove({
      did: f.did,
      head: f.head,
      parents: await epochHeads({ did: f.did, log: f.log }),
      signer: { member: f.other },
      add: f.author.add,
    })
    const registry = await registryModule.registryForLog({
      controller: f.did,
      log: {
        chain: f.log.chain,
        events: [...f.log.events, rmv],
      },
    })
    await expect(
      async () =>
        await authenticateLifecycleProof({ controllerID: f.did, verified: f.entry, registry }),
    ).rejects.toThrow(expect.objectContaining({ detail: 'not-endorsed' }))
  })

  test('partial closure refused', async () => {
    const f = await fixture()
    const registry = await registryModule.registryForLog({
      controller: f.did,
      log: asControllerLog(f.log.chain),
    })
    await expect(
      async () =>
        await authenticateLifecycleProof({ controllerID: f.did, verified: f.entry, registry }),
    ).rejects.toThrow(
      expect.objectContaining({ constructor: RevokeProofError, detail: 'effects-mismatch' }),
    )
  })

  test('saturated proof refused', async () => {
    const crypto = await createNapiCrypto()
    expect(crypto.backend).toBe('napi')
    const f = await fixture()
    const log = await saturatedLog()
    const rev = await createRevoke({
      did: f.did,
      head: f.head,
      parents: [f.head.epoch],
      signer: f.root,
      target,
    })
    f.value.proof = { chain: [], events: [...log.events, rev] }
    f.value.effects = [{ kind: 'deny', did: target, ref: { event: digestOf(rev.event) } }]
    await expect(
      async () =>
        await authenticateLifecycleProof({
          controllerID: f.did,
          verified: f.entry,
          registry: f.group.registry,
          options: { crypto },
        }),
    ).rejects.toThrow(expect.objectContaining({ detail: 'too-large' }))
  }, 120_000)

  test('deny read from head, not states.at(-1)', async () => {
    const f = await fixture()
    const folded = await foldControllerLog({
      did: f.did,
      log: {
        chain: f.log.chain,
        events: [...f.log.events, f.rev],
      },
    })
    expect(folded.ok && folded.states.at(-1)?.deny.has(target)).toBe(false)
    expect(folded.ok && folded.head.deny.has(target)).toBe(true)
    const result = await verifyLifecycleProof({ group: f.group, verified: f.entry })
    expect(result.revoked).toEqual([{ did: target }])
  })

  test('stored epoch deny upgrades to chain form after settle', async () => {
    const f = await fixture()
    const log: ControllerLog = { chain: f.log.chain, events: [...f.log.events, f.rev] }
    const folded = await foldControllerLog({ did: f.did, log })
    if (!folded.ok) throw new Error(folded.reason)
    const settle = await createRotate({
      seed: f.seed,
      profile: 0,
      did: f.did,
      prior: f.inception.event,
      state: folded.head,
      snapshot: snapshotOf({ state: folded.head }),
    })
    const before = await registryModule.registryApply({
      tokens: fixtureLookup(),
      verified: f.entry,
      state: f.group.registry,
      controllerID: f.did,
    })
    const entry = proofEntry({
      issuer: f.identity.id,
      subject: f.did,
      value: {
        op: 'log',
        proof: { chain: [settle], events: [] },
      },
    })
    const registry = await registryModule.registryApply({
      tokens: fixtureLookup(),
      verified: entry,
      state: before,
      controllerID: f.did,
    })
    vi.spyOn(f.group, 'registry', 'get').mockReturnValue(registry)
    const group = f.group
    expect(revocationOf({ group, did: target })).toEqual({
      controller: f.did,
      proofRef: { chainIndex: 1 },
    })
  })
})

test('reset carrying a new denial in its snapshot is ingested with a snapshot ref', async () => {
  const { group, identity } = await lifecycleGroup()
  const reset = await createReset({
    seed: controllerSeed,
    profile: 0,
    gen: 1,
    snapshot: { members: [], deny: [target] },
  })
  const value: DeviceValue = {
    op: 'reset',
    proof: asControllerLog([inception, reset]),
    effects: [{ kind: 'deny', did: target, ref: { snapshot: 1 } }],
    revoked: [{ did: identity.id }],
    removed: [],
  }
  const entry = proofEntry({ issuer: identity.id, subject: controllerID, value })
  await expect(verifyLifecycleProof({ group, verified: entry })).resolves.toMatchObject({
    revoked: [{ did: identity.id }],
    removed: [],
    removeLeafIndices: [0],
  })
  const registry = await registryModule.registryApply({
    tokens: fixtureLookup(),
    verified: entry,
    state: group.registry,
    controllerID,
  })
  expect(registry.devices.get(identity.id)).toEqual({
    controller: controllerID,
    status: 'revoked',
    reason: 'reset',
    proofRef: { snapshot: 1 },
  })
  expect(registry.devices.get(target)).toEqual({
    controller: controllerID,
    status: 'revoked',
    proofRef: { snapshot: 1 },
  })
  expect(registry.controllers.get(controllerID)?.genFloor).toBe(1)
  value.effects = [{ kind: 'deny', did: target, ref: { chainIndex: 1 } }]
  await expect(
    async () =>
      await authenticateLifecycleProof({ controllerID, verified: entry, registry: group.registry }),
  ).rejects.toThrow(expect.objectContaining({ detail: 'no-rev' }))
})

test('reset snapshot denial evicts a leaf with a current-generation prefix', async () => {
  const { group, identity } = await lifecycleGroup()
  const device = await agent(61)
  const prefix = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
  const added = await addMember({
    group,
    identity: device,
    binding: await bindingFor({ identity: device, prefix }),
  })
  const reset = await createReset({
    seed: controllerSeed,
    profile: 0,
    gen: 1,
    snapshot: { members: [], deny: [device.id] },
  })
  const entry = proofEntry({
    issuer: identity.id,
    subject: controllerID,
    value: {
      op: 'reset',
      proof: asControllerLog([inception, reset]),
      effects: [{ kind: 'deny', did: device.id, ref: { snapshot: 1 } }],
      revoked: [{ did: identity.id }],
      removed: [],
    },
  })
  const effects = await verifyLifecycleProof({ group: added.group, verified: entry })
  expect(effects.revoked).toEqual([{ did: identity.id }])
  expect(effects.removeLeafIndices).toEqual([0, 1])
})

test('a denial after reset gives its current-generation cascade the denial reference', async () => {
  const current = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
  const { group, identity } = await lifecycleGroup(current)
  const issuer = await agent(51)
  const child = await agent(61)
  const first = await addMember({
    group,
    identity: issuer,
    binding: await bindingFor({ identity: issuer, prefix: current }),
  })
  const added = await addUnevidenced({
    group: first.group,
    identity: child,
    binding: await bindingFor({
      identity: child,
      prefix: current,
      issuer: {
        identity: issuer,
        parent: await trustedGrant(issuer, current),
      },
    }),
  })
  const log = asControllerLog([...current, await revoke(current, issuer.id)])
  const entry = proofEntry({
    issuer: identity.id,
    subject: controllerID,
    value: {
      op: 'reset',
      proof: log,
      effects: [{ kind: 'deny', did: issuer.id, ref: { chainIndex: 2 } }],
      revoked: [{ did: child.id, cascadedFrom: issuer.id }],
      removed: [],
    },
  })
  await expect(
    verifyLifecycleProof({ group: added.group, verified: entry }),
  ).resolves.toMatchObject({
    genFloor: 1,
    revoked: [{ did: child.id, cascadedFrom: issuer.id }],
    removeLeafIndices: [1, 2],
  })
  const token = await signLedgerEntry({ identity, entry: entry.entry })
  const replay = await deriveGroup({
    capabilityTokens: [...fixtureLookup().held.values()],
    group: added.group,
    state: engineState(added.group) as EngineState,
  })
  await replay.applyLedgerEntries([token])
  expect(replay.registry.devices.get(child.id)?.proofRef).toEqual({ chainIndex: 2 })
  const revocation = revocationOf({ group: replay, did: child.id })
  expect(revocation).toEqual({
    controller: controllerID,
    proofRef: { chainIndex: 2 },
    reason: 'reset',
    cascadedFrom: issuer.id,
  })
  if (revocation?.cascadedFrom == null) throw new Error('Missing cascade revocation')
  const { cascadedFrom, proofRef } = revocation
  await expect(
    effectOf({
      controller: controllerID,
      log,
      claim: { kind: 'deny', did: cascadedFrom, ref: proofRef },
      genFloor: 1,
    }),
  ).resolves.not.toThrow()
})

test('deny cascade keeps evidenced children', async () => {
  const { group, identity } = await lifecycleGroup()
  const issuer = await agent(51)
  const child = await agent(61)
  const first = await addMember({
    group,
    identity: issuer,
    binding: await bindingFor({ identity: issuer }),
  })
  const binding = await bindingFor({
    identity: child,
    prefix: [inception],
    issuer: {
      identity: issuer,
      parent: await trustedGrant(issuer),
    },
  })
  const added = await addMember({ group: first.group, identity: child, binding })
  const entry = proofEntry({
    issuer: identity.id,
    subject: controllerID,
    value: {
      op: 'revoke',
      proof: asControllerLog([await revoke([inception], issuer.id)]),
      effects: [{ kind: 'deny', did: issuer.id, ref: { chainIndex: 1 } }],
      revoked: [{ did: issuer.id }],
      removed: [],
    },
  })
  const effects = await verifyLifecycleProof({ group: added.group, verified: entry })
  expect(effects.revoked).toEqual([{ did: issuer.id }])
  expect(effects.removeLeafIndices).toEqual([1])
  expect(added.group.findMemberLeafIndex(child.id)).toBe(2)
})

test.each(['duplicates', 'wrong-target', 'valid'] as const)(
  'effect proof folds once before checking %s claims',
  async (kind) => {
    const f = await buildEpoch({ members: 1 })
    const log = structuredClone(f.log)
    for (const target of [(await agent(81)).id, (await agent(82)).id]) {
      const folded = await foldControllerLog({ did: f.did, log })
      if (!folded.ok) throw new Error(folded.reason)
      log.events.push(
        await createRevoke({
          did: f.did,
          head: folded.head,
          parents: await epochHeads({ did: f.did, log: log }),
          signer: f.root,
          target,
        }),
      )
    }
    const effects = log.events
      .slice(-2)
      .map(({ event }) => {
        if (event.t !== 'rev') throw new Error('Missing revocation')
        return { kind: 'deny' as const, did: event.x, ref: { event: digestOf(event) } }
      })
      .sort((a, b) => (a.did < b.did ? -1 : a.did > b.did ? 1 : 0))
    const correct = effects[0]
    if (correct == null) throw new Error('Missing effect')
    const registry = await registryModule.registryForLog({ controller: f.did, log: f.log })
    const folds = vi.spyOn(controllerLogModule, 'foldControllerLog')
    try {
      const authenticate = async () =>
        await authenticateLifecycleProof({
          controllerID: f.did,
          verified: {
            issuer: (await agent(41)).id,
            entry: {
              type: DEVICE_ENTRY_TYPE,
              groupID: 'effect-count',
              subject: f.did,
              value: {
                op: 'revoke',
                proof: { chain: [], events: log.events.slice(-2) },
                effects:
                  kind === 'duplicates'
                    ? Array.from({ length: 100 }, () => correct)
                    : kind === 'wrong-target'
                      ? [correct, { ...correct, did: (await agent(83)).id }]
                      : effects,
                removed: [],
                revoked: [],
              },
            },
          },
          registry,
        })
      if (kind === 'valid') expect((await authenticate()).recordedLog.events).toHaveLength(3)
      else await expect(authenticate()).rejects.toThrow(new RevokeProofError('effects-mismatch'))
      expect(
        folds.mock.calls.filter(([{ log }]) => log.events.some(({ event }) => event.t === 'rev'))
          .length,
      ).toBeLessThanOrEqual(1)
    } finally {
      folds.mockRestore()
    }
  },
)

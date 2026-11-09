import { nobleCrypto } from '@kokuin/crypto'
import { encodeMultibase, normalizeDID, type OwnIdentity, stringifyToken } from '@kokuin/token'
import * as Mls from '@kumiai/mls'
import {
  type ControllerBinding,
  createGroup,
  sealCapturedGroupInfo,
  sealRecoveryVerdict,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import { PeerRemovedError, type SendAdmission } from '@kumiai/rpc'
import { sha256 } from '@noble/hashes/sha2.js'
import { toB64U } from '@sozai/codec'
import {
  createGroupInfoWithExternalPubAndRatchetTree,
  defaultExtensionTypes,
  encode,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'
import { expect, test, vi } from 'vitest'

import { createGroupMLS, groupHandleAccess } from '../src/mls.js'
import * as recovery from '../src/recovery.js'
import * as recoveryCodec from '../src/recovery-codec.js'
import * as recoveryPublicState from '../src/recovery-public-state.js'
import { forkCaptureTranscriptPermitted } from '../src/registry/recovery-coordinator.js'
import { controlCommands } from '../src/registry/source-control-commands.js'
import { recoveryTrustFor } from '../src/registry/trust.js'
import { createCapturedFormerMember } from './fixtures/captured-recovery.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import { testGroupMLSDependencies } from './fixtures/real-group.js'
import { registerFixtureRequest } from './fixtures/registry.js'

test('retained former-member proof authenticates through the public trust adapter', async () => {
  const s = await createCapturedFormerMember()
  const held = await recovery.createRecoveryRequestFromTrust({
    trust: s.trust,
    identity: s.requester.identity,
    requestID: 'former',
    comparisonEpoch: 1,
  })
  const request = new TextDecoder().decode(held.request)
  expect((await Mls.verifyRecoveryRequest({ token: request })).comparisonEpoch).toBe(1)
  const evidence = await Mls.sealRosterAbsenceReply({
    group: s.responder.handle,
    identity: s.responder.identity,
    request,
    captureHead: 'head',
    retainedRosterFacts: s.retainedRosterFacts,
    lineage: s.lineage,
  })
  if (evidence === null) throw new Error('Missing former-member reply')
  const params = {
    trust: s.trust,
    requestID: 'former',
    requestKey: held.requestKey,
    evidence,
    options: {},
  }
  expect(await recovery.verifyRosterAbsence(params)).toMatchObject({
    requesterDID: s.requester.identity.id,
    responderDID: s.responder.identity.id,
    epoch: 2,
    captureHead: 'head',
    confirmedTranscriptHash: toB64U(s.responder.handle.state.groupContext.confirmedTranscriptHash),
    lineage: [{ epoch: 1 }, { epoch: 2 }],
  })
  expect(await recovery.authenticateRecoveryReply({ ...params, sealed: evidence })).toBeNull()
  const denied = {
    ...s.trust,
    registry: {
      ...s.trust.registry,
      devices: new Map(s.trust.registry.devices).set(s.responder.identity.id, {
        controller: s.responder.handle.anchor.controller ?? s.responder.identity.id,
        status: 'revoked' as const,
      }),
    },
  }
  expect(await recovery.verifyRosterAbsence({ ...params, trust: denied })).toBeNull()
  const failure = new TypeError('Signature provider unavailable')
  await expect(
    recovery.verifyRosterAbsence({
      ...params,
      options: {
        cryptoProvider: {
          async getCiphersuiteImpl() {
            throw failure
          },
        },
      },
    }),
  ).rejects.toBe(failure)
})

const lifecycle = (await import(
  new URL('../../mls/test/fixtures/lifecycle-ledger.ts', import.meta.url).href
)) as {
  agent(byte: number): OwnIdentity
  bindingFor(identity: OwnIdentity): Promise<ControllerBinding>
}

async function fixture() {
  const identity = lifecycle.agent(43)
  const creatorBinding1 = await lifecycle.bindingFor(identity)
  const { group } = await createGroup({
    identity,
    groupID: 'retained-recovery',
    controllerLog: { chain: creatorBinding1.prefix, events: [] },
    controller: creatorBinding1,
  })
  const trust = recoveryTrustFor(group, { groupID: group.groupID, incarnation: 1 }, null)
  return { identity, group, trust }
}

test('retained trust requests are UTF-8 and captured replies authenticate without private state', async () => {
  const { identity, group, trust } = await fixture()
  const held = await recovery.createRecoveryRequestFromTrust({
    trust,
    identity,
    requestID: 'retained',
  })
  expect(held.request).toBeInstanceOf(Uint8Array)
  const request = new TextDecoder().decode(held.request)
  expect((await verifyRecoveryRequest({ token: request })).requestID).toBe('retained')
  const sealed = await sealCapturedGroupInfo({ group, identity, request, captureHead: 'captured' })
  const params = { trust, sealed, requestID: 'retained', requestKey: held.requestKey, options: {} }
  const reply = await recovery.authenticateRecoveryReply(params)
  expect(reply?.captureHead).toBe('captured')
  expect(reply?.groupInfoAuthenticator).toEqual(group.state.keySchedule.epochAuthenticator)
  const verdict = {
    groupID: group.groupID,
    requestID: 'retained',
    position: 'position',
    commitDigest: 'commit',
    verdict: 'refused' as const,
    reason: 'policy' as const,
  }
  expect(
    await recovery.openRecoveryVerdictFromTrust({
      ...params,
      sealed: await sealRecoveryVerdict({ group, identity, request, verdict }),
    }),
  ).toEqual({ signer: identity.id, verdict })
  expect(
    await recovery.openRecoveryVerdictFromTrust({ ...params, sealed: new Uint8Array([0]) }),
  ).toBeNull()
})

for (const fault of ['provider', 'trusted-reader'] as const) {
  test(`retained verdict authentication preserves ${fault} errors`, async () => {
    const { identity, group, trust } = await fixture()
    const held = await recovery.createRecoveryRequestFromTrust({
      trust,
      identity,
      requestID: 'errors',
    })
    const sealed = await sealRecoveryVerdict({
      group,
      identity,
      request: new TextDecoder().decode(held.request),
      verdict: {
        groupID: group.groupID,
        requestID: 'errors',
        position: 'position',
        commitDigest: 'digest',
        verdict: 'superseded',
      },
    })
    const failure = new Error(`Retained ${fault} unavailable`)
    const params = { trust, sealed, requestID: 'errors', requestKey: held.requestKey, options: {} }
    if (fault === 'provider') {
      await expect(
        recovery.openRecoveryVerdictFromTrust({
          ...params,
          options: {
            cryptoProvider: {
              async getCiphersuiteImpl() {
                throw failure
              },
            },
          },
        }),
      ).rejects.toBe(failure)
    } else {
      await expect(
        recovery.openRecoveryVerdictFromTrust({
          ...params,
          trust: {
            ...trust,
            get registry(): typeof trust.registry {
              throw failure
            },
          },
        }),
      ).rejects.toBe(failure)
    }
  })
}

test('retained authentication refuses wrong group, anchor, binding, signer and floors', async () => {
  const { identity, group, trust } = await fixture()
  const held = await recovery.createRecoveryRequestFromTrust({
    trust,
    identity,
    requestID: 'checks',
  })
  const sealed = await sealCapturedGroupInfo({
    group,
    identity,
    request: new TextDecoder().decode(held.request),
    captureHead: null,
  })
  const params = { trust, sealed, requestID: 'checks', requestKey: held.requestKey, options: {} }
  const binding = trust.binding
  if (binding === null) throw new Error('Missing lifecycle binding')
  for (const changed of [
    { ...trust, groupID: 'other-group' },
    { ...trust, genesisAnchor: new Uint8Array() },
    { ...trust, binding: null },
    { ...trust, signerTree: [] },
    {
      ...trust,
      registry: {
        ...trust.registry,
        controllers: new Map([
          [
            binding.id,
            {
              attestations: new Map(),
              removedMembers: new Map(),
              survivorGrants: new Map(),
              genFloor: 100,
              timeFloor: 0,
            },
          ],
        ]),
      },
    },
  ]) {
    expect(await recovery.authenticateRecoveryReply({ ...params, trust: changed })).toBeNull()
  }
  expect(await recovery.authenticateRecoveryReply({ ...params, requestID: 'other' })).toBeNull()
})

async function capturedFixture(options: Mls.GroupOptions = {}) {
  const { createRealGroup, testHandleAccess, testGroupMLSDependencies } = await import(
    './fixtures/real-group.js'
  )
  const { createGroupMLS } = await import('../src/mls.js')
  const { recoveryTrustDigest } = await import('../src/recovery-trust-digest.js')
  const real = await createRealGroup(2, 'captured-port')
  const member = real.members[0]
  const responder = real.members[1]
  if (member === undefined || responder === undefined) throw new Error('Missing members')
  const trust = recoveryTrustFor(member.handle, { groupID: 'captured-port', incarnation: 1 }, null)
  const source = {
    key: { groupID: trust.groupID, incarnation: 1 },
    stateVersion: 4,
    lifetimeRevision: 2,
    identity: null,
    trust,
    trustDigest: recoveryTrustDigest(trust),
  }
  const access = testHandleAccess({
    handle: () => member.handle,
    adopt: () => {
      throw new Error('Ordinary adoption')
    },
  })
  access.read = async () => {
    throw new Error('Old private handle opened')
  }
  access.readControl = async () => {
    throw new Error('Old private handle opened')
  }
  const accepted: Array<unknown> = []
  const target = { targetID: 'hub', topicID: 'commits' }
  const environment = {
    identity: member.identity,
    options,
    accept: async (...args: Array<unknown>) => {
      accepted.push(args)
    },
  }
  const dependencies = testGroupMLSDependencies(access)
  const readSource = vi.fn(async () => source)
  const port = createGroupMLS({
    ...dependencies,
    identity: member.identity,
    entrySlot: member.slot,
    recoveryAdoption: {
      target,
      environment,
      readRecoverySource: readSource,
      accept: environment.accept,
    },
  })
  const requestID = 'attempt-X'
  const held = await port.createRecoveryRequest({ requestID })
  const sealed = await sealCapturedGroupInfo({
    group: responder.handle,
    identity: responder.identity,
    request: new TextDecoder().decode(held.request),
    captureHead: 'head-X',
  })
  return {
    real,
    control: dependencies.control,
    readSource,
    member,
    responder,
    source,
    port,
    target,
    environment,
    accepted,
    requestID,
    sealed,
    ...held,
  }
}

test.each([
  { workflow: 'build', pause: 'auth', target: 'join' },
  { workflow: 'build', pause: 'join', target: 'restore' },
  { workflow: 'restore', pause: 'auth', target: 'restore' },
  { workflow: 'restore', pause: 'restore', target: 'confirmation' },
  { workflow: 'inspect', pause: 'auth', target: 'inspect' },
  { workflow: 'serialize', pause: 'entry', target: 'encode' },
  { workflow: 'confirmation', pause: 'entry', target: 'confirmation' },
  { workflow: 'confirmation', pause: 'confirmation', target: 'tag' },
  { workflow: 'build', pause: 'entry', target: 'auth' },
  { workflow: 'inspect', pause: 'entry', target: 'auth' },
  { workflow: 'reconcile', pause: 'entry', target: 'decode' },
  { workflow: 'reconcile', pause: 'auth', target: 'auth' },
  { workflow: 'reconcile', pause: 'recapture-auth', target: 'verify' },
  { workflow: 'reconcile', pause: 'ciphersuite', target: 'verify' },
])(
  'captured recovery refuses terminal $workflow $target after $pause',
  async ({ workflow, pause, target }) => {
    const s = await capturedFixture()
    const pending = await recovery.buildRecoveryCandidate(s)
    if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    await pending.confirmationKey({ position: 'p', commitDigest: 'd' })
    const candidate = pending.serialize()
    const { capturedRecord } = await import('./fixtures/captured-recovery.js')
    const record = capturedRecord(pending, s.request, s.requestKey, s.requestID)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let terminal = false
    const after: Array<string> = []
    const count = (name: string) => {
      if (terminal) after.push(name)
    }
    const hold = async (name: string) => {
      if (pause !== name) return
      entered.resolve()
      await release.promise
    }
    let authentications = 0
    let recaptureAuthenticated = false
    const authenticate = Mls.authenticateRecoveryReply
    const auth = vi.spyOn(Mls, 'authenticateRecoveryReply').mockImplementation(async (...args) => {
      count('auth')
      const result = await authenticate(...args)
      if (++authentications === 2 && workflow === 'reconcile') {
        recaptureAuthenticated = true
        await hold('recapture-auth')
      }
      await hold('auth')
      return result
    })
    const joinGroup = Mls.joinGroupExternal
    const join = vi.spyOn(Mls, 'joinGroupExternal').mockImplementation(async (...args) => {
      count('join')
      const result = await joinGroup(...args)
      await hold('join')
      return result
    })
    const restoreGroup = Mls.restoreGroup
    const restore = vi.spyOn(Mls, 'restoreGroup').mockImplementation(async (...args) => {
      count('restore')
      const result = await restoreGroup(...args)
      await hold('restore')
      return result
    })
    const confirm = Mls.confirmationKey
    let confirmationKey: Uint8Array | undefined
    const confirmation = vi.spyOn(Mls, 'confirmationKey').mockImplementation(async (...args) => {
      count('confirmation')
      const result = await confirm(...args)
      confirmationKey = result
      await hold('confirmation')
      return result
    })
    const tag = vi.spyOn(Mls, 'confirmationTag')
    const verifyGroupInfo = recoveryPublicState.verifyOfferedGroupInfo
    const verify = vi
      .spyOn(recoveryPublicState, 'verifyOfferedGroupInfo')
      .mockImplementation((...args) => {
        count('verify')
        return verifyGroupInfo(...args)
      })
    const decodeCandidate = recoveryCodec.decodeCapturedRecoveryCandidate
    const decode = vi
      .spyOn(recoveryCodec, 'decodeCapturedRecoveryCandidate')
      .mockImplementation((...args) => {
        count('decode')
        return decodeCandidate(...args)
      })
    const inspectGroup = Mls.inspectRecoveryGroupInfo
    const inspect = vi.spyOn(Mls, 'inspectRecoveryGroupInfo').mockImplementation((...args) => {
      count('inspect')
      return inspectGroup(...args)
    })
    const encodeCandidate = recoveryCodec.encodeCapturedRecoveryCandidate
    const encode = vi
      .spyOn(recoveryCodec, 'encodeCapturedRecoveryCandidate')
      .mockImplementation((...args) => {
        count('encode')
        return encodeCandidate(...args)
      })
    const environment = {
      ...s.environment,
      options: {
        ...s.environment.options,
        cryptoProvider: {
          async getCiphersuiteImpl(id: number) {
            const suite = await Mls.nobleCryptoProvider.getCiphersuiteImpl(id)
            if (recaptureAuthenticated) await hold('ciphersuite')
            return suite
          },
        },
      },
      assertNotTerminal: () => {
        if (terminal) throw new PeerRemovedError()
      },
    }
    const work = (async () => {
      if (workflow === 'serialize' || workflow === 'confirmation') {
        const restored = await recovery.restoreRecoveryCandidate({ ...s, candidate, environment })
        if (pause === 'entry') await hold('entry')
        return workflow === 'serialize'
          ? restored.serialize()
          : restored.confirmationKey({ position: 'p', commitDigest: 'd' })
      }
      if (pause === 'entry') await hold('entry')
      if (workflow === 'reconcile')
        return recovery.reconcileRecoveryCapture({
          ...s,
          record,
          reply: {
            sealed: s.sealed,
            requestID: s.requestID,
            requestKey: s.requestKey,
            epochFloor: null,
          },
          environment,
        })
      if (workflow === 'restore')
        return recovery.restoreRecoveryCandidate({ ...s, candidate, environment })
      if (workflow === 'inspect')
        return recovery.inspectRecoveryCapture({
          source: s.source,
          reply: {
            sealed: s.sealed,
            requestID: s.requestID,
            requestKey: s.requestKey,
            epochFloor: null,
          },
          environment,
        })
      return recovery.buildRecoveryCandidate({ ...s, environment })
    })().catch((error: unknown) => error)
    try {
      expect(await Promise.race([entered.promise.then(() => true), work.then(() => false)])).toBe(
        true,
      )
      terminal = true
      tag.mockClear()
      release.resolve()
      const result = await work
      expect(after).not.toContain(target)
      expect(result).toMatchObject({ name: 'PeerRemovedError' })
      if (pause === 'confirmation') {
        expect(tag).not.toHaveBeenCalled()
        expect(confirmationKey).toEqual(new Uint8Array(32))
      }
    } finally {
      release.resolve()
      await work
      for (const spy of [auth, join, restore, confirmation, inspect, encode, decode, tag, verify])
        spy.mockRestore()
    }
  },
)

test('captured recovery refuses terminal binding authentication in the delayed join callback', async () => {
  const { requester, responder, trust } = await createCapturedFormerMember(true)
  const identity = requester.identity
  const { recoveryTrustDigest } = await import('../src/recovery-trust-digest.js')
  const requestID = 'delayed-binding'
  const held = await recovery.createRecoveryRequestFromTrust({ trust, identity, requestID })
  const sealed = await sealCapturedGroupInfo({
    group: responder.handle,
    identity: responder.identity,
    request: new TextDecoder().decode(held.request),
    captureHead: 'head',
  })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let terminal = false
  const joinGroup = Mls.joinGroupExternal
  const join = vi.spyOn(Mls, 'joinGroupExternal').mockImplementation(async (params) => {
    return await joinGroup({
      ...params,
      beforeBinding: async (...args) => {
        entered.resolve()
        await release.promise
        await params.beforeBinding?.(...args)
      },
    })
  })
  const binding = vi.spyOn(Mls, 'assertRecoveryBinding')
  const work = recovery
    .buildRecoveryCandidate({
      source: {
        key: { groupID: trust.groupID, incarnation: 1 },
        stateVersion: 1,
        lifetimeRevision: 1,
        identity: null,
        trust,
        trustDigest: recoveryTrustDigest(trust),
      },
      sealed,
      requestID,
      requestKey: held.requestKey,
      target: { targetID: 'hub', topicID: 'commits' },
      environment: {
        identity,
        options: {},
        accept: async () => {
          throw new Error('Unexpected adoption')
        },
        assertNotTerminal: () => {
          if (terminal) throw new PeerRemovedError()
        },
      },
    })
    .catch((error: unknown) => error)
  try {
    expect(await Promise.race([entered.promise.then(() => true), work.then(() => false)])).toBe(
      true,
    )
    terminal = true
    release.resolve()
    const result = await work
    expect(binding.mock.calls.length).toBe(0)
    expect(result).toMatchObject({ name: 'PeerRemovedError' })
  } finally {
    release.resolve()
    await work
    binding.mockRestore()
    join.mockRestore()
  }
})

test.each(['request', 'verdict', 'absence', 'apply', 'decode', 'sign', 'join', 'restore'] as const)(
  'recovery adapter rechecks terminal admission after source awaits before %s',
  async (boundary) => {
    const s = await capturedFixture()
    const pending = await recovery.buildRecoveryCandidate(s)
    if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    const candidate = pending.serialize()
    const original = groupHandleAccess.get(s.port)
    if (original === undefined || !('replace' in original))
      throw new Error('Missing unmanaged source access')
    let admission: SendAdmission = { epoch: 0, admissible: true }
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const readSource = async () => {
      if (boundary !== 'join' && boundary !== 'restore') {
        entered.resolve()
        await release.promise
      }
      return s.source
    }
    const port = createGroupMLS({
      ...testGroupMLSDependencies({ ...original, admission: () => admission }, s.control),
      readRecoverySource: readSource,
      identity: s.member.identity,
      entrySlot: s.member.slot,
      recoveryAdoption: {
        target: s.target,
        environment: s.environment,
        readRecoverySource: readSource,
        accept: s.environment.accept,
      },
    })
    const authenticate = Mls.authenticateRecoveryReply
    const joinGroup = Mls.joinGroupExternal
    const raw = {
      request: vi.spyOn(Mls, 'createRecoveryRequestFromTrust'),
      verdict: vi.spyOn(Mls, 'openRecoveryVerdictFromTrust'),
      absence: vi.spyOn(Mls, 'verifyRosterAbsence'),
      apply: vi.spyOn(Mls, 'authenticateRecoveryReply'),
      decode: vi.spyOn(recoveryCodec, 'decodeCapturedRecoveryCandidate'),
      sign: vi.spyOn(s.member.identity, 'signToken'),
      join: vi.spyOn(Mls, 'joinGroupExternal'),
      restore: vi.spyOn(Mls, 'restoreGroup'),
    }
    let authentications = 0
    if (boundary === 'join')
      raw.apply.mockImplementation(async (...args) => {
        const result = await authenticate(...args)
        if (++authentications === 2) {
          entered.resolve()
          await release.promise
        }
        return result
      })
    if (boundary === 'restore')
      raw.join.mockImplementation(async (...args) => {
        const result = await joinGroup(...args)
        entered.resolve()
        await release.promise
        return result
      })
    const captured = port.capturedRecovery
    if (captured === undefined) throw new Error('Missing captured port')
    const checkAbsence = captured.checkRosterAbsence
    if (checkAbsence === undefined) throw new Error('Missing absence check')
    const work = (async () => {
      switch (boundary) {
        case 'request':
          return port.createRecoveryRequest({ requestID: 'new-request' })
        case 'verdict':
          return port.openRecoveryVerdict({
            sealed: new Uint8Array([1]),
            requestID: s.requestID,
            requestKey: s.requestKey,
          })
        case 'absence':
          return checkAbsence(new Uint8Array([1]), s.requestID, s.requestKey)
        case 'apply':
          return captured.applyRecovery(s.sealed, s.requestID, s.requestKey)
        case 'join':
          return captured.applyRecovery(s.sealed, s.requestID, s.requestKey)
        case 'restore':
          return captured.applyRecovery(s.sealed, s.requestID, s.requestKey)
        case 'decode':
          return captured.restoreRecovery(candidate, s.requestKey)
        case 'sign':
          return port.signRecoveryConfirmation({
            groupID: s.source.key.groupID,
            requestID: s.requestID,
            position: 'p',
            commitDigest: 'd',
          })
      }
    })().catch((error: unknown) => error)
    try {
      expect(await Promise.race([entered.promise.then(() => true), work.then(() => false)])).toBe(
        true,
      )
      admission = { epoch: 0, admissible: false, reason: 'terminal' }
      for (const spy of Object.values(raw)) spy.mockClear()
      release.resolve()
      const result = await work
      expect(raw[boundary]).not.toHaveBeenCalled()
      expect(result).toMatchObject({ name: 'PeerRemovedError' })
    } finally {
      release.resolve()
      await work
      for (const spy of Object.values(raw)) spy.mockRestore()
    }
  },
)

test.each(['manual', 'fork'] as const)(
  'saved recovery refuses terminal %s decode after admission awaits',
  async (branch) => {
    const s = await capturedFixture()
    const pending = await recovery.buildRecoveryCandidate(s)
    if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    const candidate = pending.serialize()
    const original = groupHandleAccess.get(s.port)
    if (original === undefined || !('replace' in original))
      throw new Error('Missing unmanaged source access')
    let admission: SendAdmission = { epoch: 0, admissible: true }
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pause = async () => {
      entered.resolve()
      await release.promise
    }
    const snapshot = await s.control.load()
    const port = createGroupMLS({
      ...testGroupMLSDependencies({ ...original, admission: () => admission }, s.control),
      identity: s.member.identity,
      entrySlot: s.member.slot,
      control: {
        ...s.control,
        load: async () => {
          if (branch === 'fork') await pause()
          return branch === 'manual'
            ? snapshot
            : {
                ...snapshot,
                forkRecoveryAttempt: {
                  id: 'fork-attempt',
                  source: s.source.key,
                  forkRecovery: {
                    attemptID: 'fork-attempt',
                    noticeID: 'fork-notice',
                    splitEpoch: 0,
                    otherAuthHash: 'other',
                    responderKeyHash: 'responder',
                    source: s.source.key,
                    evidence: new Uint8Array([1]),
                  },
                },
              }
        },
      },
      recoveryAdoption: {
        target: s.target,
        environment: s.environment,
        readRecoverySource: s.readSource,
        accept: s.environment.accept,
        manualRecovery:
          branch === 'manual'
            ? { authorisationID: 'manual', source: s.source.key, check: pause }
            : undefined,
      },
    })
    const decode = vi.spyOn(recoveryCodec, 'decodeCapturedRecoveryCandidate')
    const work = port.capturedRecovery
      ?.restoreRecovery(candidate, s.requestKey)
      .catch((error: unknown) => error)
    try {
      expect(
        await Promise.race([
          entered.promise.then(() => true),
          Promise.resolve(work).then(() => false),
        ]),
      ).toBe(true)
      admission = { epoch: 0, admissible: false, reason: 'terminal' }
      decode.mockClear()
      release.resolve()
      const result = await work
      expect(decode).not.toHaveBeenCalled()
      expect(result).toMatchObject({ name: 'PeerRemovedError' })
    } finally {
      release.resolve()
      await work
      decode.mockRestore()
    }
  },
)

async function attestInfo(
  s: Awaited<ReturnType<typeof capturedFixture>>,
  request: Uint8Array,
  groupInfo: Uint8Array,
): Promise<Uint8Array> {
  const verified = await verifyRecoveryRequest({ token: new TextDecoder().decode(request) })
  const token = new TextEncoder().encode(
    stringifyToken(
      await s.responder.identity.signToken({
        payload: {
          type: 'kumiai.recovery-groupinfo',
          groupID: s.source.key.groupID,
          requestID: verified.requestID,
          groupInfoDigest: encodeMultibase(sha256(groupInfo)),
          groupInfoAuthenticator: toB64U(s.responder.handle.state.keySchedule.epochAuthenticator),
          captureHead: null,
        },
        ...{ embedLongForm: true },
      }),
    ),
  )
  const field = (bytes: Uint8Array) => {
    const framed = new Uint8Array(4 + bytes.length)
    new DataView(framed.buffer).setUint32(0, bytes.length)
    framed.set(bytes, 4)
    return framed
  }
  const utf8 = new TextEncoder()
  const plaintext = new Uint8Array([...field(token), ...groupInfo])
  const hpke = s.responder.handle.context.cipherSuite.hpke
  const { enc, ct } = await hpke.seal(
    await hpke.importPublicKey(verified.ephemeralPublicKey),
    plaintext,
    utf8.encode('kumiai/mls/recovery/v2'),
    new Uint8Array([
      ...utf8.encode('kumiai/mls/recovery-aad/v2'),
      ...field(utf8.encode(verified.groupID)),
      ...field(utf8.encode(normalizeDID(verified.requesterDID))),
      ...field(utf8.encode(verified.requestID)),
    ]),
  )
  return new Uint8Array([2, ...enc, ...ct])
}

test.each([
  ['epoch', true],
  ['epoch', false],
  ['tree', true],
  ['tree', false],
  ['signature', true],
  ['signer', true],
  ['malformed tree', true],
] as const)(
  'recapture refuses re-attested invalid MLS %s with exact leaf present %s',
  async (fault, applied) => {
    const s = await capturedFixture()
    const captured = s.port.capturedRecovery
    if (captured === undefined) throw new Error('Missing captured port')
    const pending = await captured.applyRecovery(s.sealed, s.requestID, s.requestKey)
    if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    const { capturedRecord } = await import('./fixtures/captured-recovery.js')
    const record = capturedRecord(pending, s.request, s.requestKey, s.requestID)
    const before = record.candidate.slice()
    if (applied) await s.responder.handle.processMessage({ message: pending.commit })
    else s.responder.handle = (await Mls.commitKeyRotation(s.responder.handle)).newGroup
    const state = Mls.decodeClientState(Mls.encodeClientState(s.responder.handle.state))
    if (state === undefined) throw new Error('Missing public-state fixture')
    if (fault === 'tree') {
      const node = state.ratchetTree.find((node) => node?.nodeType === 2)
      if (node?.nodeType !== 2) throw new Error('Missing parent node')
      node.parent.hpkePublicKey[0] = (node.parent.hpkePublicKey[0] ?? 0) ^ 1
    }
    const groupInfo = await createGroupInfoWithExternalPubAndRatchetTree(
      state,
      [],
      s.responder.handle.context.cipherSuite,
    )
    if (fault === 'epoch') groupInfo.groupContext.epoch++
    if (fault === 'signature') groupInfo.signature[0] = (groupInfo.signature[0] ?? 0) ^ 1
    if (fault === 'signer') groupInfo.signer = state.ratchetTree.length + 1
    if (fault === 'malformed tree') {
      const tree = groupInfo.extensions.find(
        (entry) => entry.extensionType === defaultExtensionTypes.ratchet_tree,
      )
      if (tree === undefined) throw new Error('Missing tree extension')
      tree.extensionData = new Uint8Array([1, 0])
    }
    const fresh = await s.port.createRecoveryRequest({ requestID: 'fresh-invalid-mls' })
    const sealed = await attestInfo(
      s,
      fresh.request,
      encode(mlsMessageEncoder, {
        version: 1,
        wireformat: wireformats.mls_group_info,
        groupInfo,
      }),
    )
    expect(
      await recovery.authenticateRecoveryReply({
        trust: s.source.trust,
        sealed,
        requestID: 'fresh-invalid-mls',
        requestKey: fresh.requestKey,
        options: {},
      }),
    ).not.toBeNull()
    const builds = vi.spyOn(Mls, 'joinGroupExternal')
    try {
      expect(
        await captured.reconcileCapture(record, {
          sealed,
          requestID: 'fresh-invalid-mls',
          requestKey: fresh.requestKey,
          epochFloor: null,
        }),
      ).toEqual({ kind: 'retry' })
      expect(builds).not.toHaveBeenCalled()
      expect(record.candidate).toEqual(before)
    } finally {
      builds.mockRestore()
    }
  },
)

test.each(['source', 'control', 'crypto'] as const)(
  'recapture preserves unexpected provider error identity: %s',
  async (provider) => {
    const s = await capturedFixture()
    const captured = s.port.capturedRecovery
    if (captured === undefined) throw new Error('Missing captured port')
    const pending = await captured.applyRecovery(s.sealed, s.requestID, s.requestKey)
    if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    const { capturedRecord } = await import('./fixtures/captured-recovery.js')
    const record = capturedRecord(pending, s.request, s.requestKey, s.requestID)
    const failure = new Error(`Unexpected ${provider} failure`)
    if (provider === 'source') s.readSource.mockRejectedValue(failure)
    if (provider === 'control') vi.spyOn(s.control, 'load').mockRejectedValue(failure)
    if (provider === 'crypto')
      s.environment.options.cryptoProvider = {
        async getCiphersuiteImpl() {
          throw failure
        },
      }
    await expect(
      captured.reconcileCapture(record, {
        sealed: s.sealed,
        requestID: s.requestID,
        requestKey: s.requestKey,
        epochFloor: null,
      }),
    ).rejects.toBe(failure)
  },
)

test('captured preparation and restoration preserve attestation, origin, tuple and portable acceptance without old state', async () => {
  const s = await capturedFixture()
  expect(s.port.capturedRecovery).toBeDefined()
  const captured = s.port.capturedRecovery
  if (captured === undefined) throw new Error('Missing captured port')
  const pending = await captured.applyRecovery(s.sealed, s.requestID, s.requestKey)
  if (pending == null || 'renewalRequired' in pending)
    throw new Error('Expected captured candidate')
  const { decodeCapturedRecoveryCandidate } = await import('../src/recovery-codec.js')
  const { asLogPosition } = await import('@kumiai/rpc')
  expect(pending.source).toEqual(s.source)
  expect(pending.target).toEqual({
    ...s.target,
    captureHead: 'head-X',
    groupInfoEpoch: pending.epoch - 1,
    groupInfoAuthenticator: s.responder.handle.state.keySchedule.epochAuthenticator,
  })
  pending.source.trustDigest = 'mutated'
  pending.target.groupInfoAuthenticator.fill(0)
  const key = await pending.confirmationKey({ position: 'position-X', commitDigest: 'digest-X' })
  const bytes = pending.serialize()
  const snapshot = decodeCapturedRecoveryCandidate(bytes, s.requestKey)
  expect(snapshot.attestedReply).toEqual(s.sealed)
  expect(snapshot.source).toEqual(s.source)
  expect(snapshot.target.groupInfoAuthenticator).toEqual(
    s.responder.handle.state.keySchedule.epochAuthenticator,
  )
  const restored = await captured.restoreRecovery(bytes, s.requestKey)
  expect(restored.commit).toEqual(pending.commit)
  expect(
    await restored.confirmationKey({ position: 'position-X', commitDigest: 'digest-X' }),
  ).toEqual(key)
  await expect(
    restored.confirmationKey({ position: 'other', commitDigest: 'digest-X' }),
  ).rejects.toThrow('bound')
  const proof = {
    ...restored.target,
    position: asLogPosition('position-X'),
    payloadDigest: 'payload',
    verdict: new Uint8Array([1]),
  }
  const write = () => ({ mutationID: 'switch', changes: {} })
  await expect(restored.onAccepted({ ...s.source, trust: {} }, proof, write)).rejects.toThrow()
  expect(s.accepted).toHaveLength(0)
  await restored.onAccepted(s.source, proof, write)
  expect(s.accepted).toHaveLength(1)
})

test('captured recapture authenticates and classifies saved X without another build or private state', async () => {
  const s = await capturedFixture()
  expect(s.port.capturedRecovery).toBeDefined()
  const captured = s.port.capturedRecovery
  if (captured === undefined) throw new Error('Missing captured port')
  const builds = vi.spyOn(Mls, 'joinGroupExternal')
  const pending = await captured.applyRecovery(s.sealed, s.requestID, s.requestKey)
  if (pending == null || 'renewalRequired' in pending)
    throw new Error('Expected captured candidate')
  const {
    asLogPosition,
    digestAppliedCommit,
    encodeCommitFrame,
    encodeHandshakeFrame,
    HANDSHAKE_KIND,
  } = await import('@kumiai/rpc')
  const payload = encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.commit,
    payload: encodeCommitFrame({ commit: pending.commit, sealedEntries: new Uint8Array() }),
  })
  const record = {
    format: 2 as const,
    id: 'X',
    publishID: 'X',
    stage: 'built' as const,
    source: pending.source,
    target: pending.target,
    captureHead: pending.target.captureHead,
    searchFrom: pending.target.captureHead,
    expectedHead: pending.target.captureHead,
    trigger: 'automatic' as const,
    authorisationID: null,
    switchMutationID: null,
    destinationKey: null,
    payload,
    payloadDigest: digestAppliedCommit(payload),
    digest: digestAppliedCommit(pending.commit),
    requestID: s.requestID,
    request: s.request,
    requestKey: s.requestKey,
    candidate: pending.serialize(),
    candidateIdentity: pending.candidateIdentity,
    epochAfter: pending.epoch,
    ledgerBefore: [],
  }
  const before = record.candidate.slice()
  const fresh = await s.port.createRecoveryRequest({ requestID: 'fresh' })
  const sealed = await sealCapturedGroupInfo({
    group: s.responder.handle,
    identity: s.responder.identity,
    request: new TextDecoder().decode(fresh.request),
    captureHead: 'lower',
  })
  const recapture = { sealed, requestID: 'fresh', requestKey: fresh.requestKey, epochFloor: null }
  expect(await captured.reconcileCapture(record, recapture)).toEqual({
    kind: 'head-only',
    head: asLogPosition('lower'),
  })
  expect(
    await captured.reconcileCapture(record, { ...recapture, epochFloor: pending.epoch }),
  ).toEqual({ kind: 'retry', reason: 'target-behind' })
  expect(await captured.reconcileCapture(record, { ...recapture, requestID: 'wrong' })).toEqual({
    kind: 'retry',
  })
  await expect(
    captured.reconcileCapture(
      { ...record, target: { ...record.target, topicID: 'wrong' } },
      recapture,
    ),
  ).rejects.toThrow('association')
  await s.responder.handle.processMessage({ message: pending.commit })
  const later = await sealCapturedGroupInfo({
    group: s.responder.handle,
    identity: s.responder.identity,
    request: new TextDecoder().decode(fresh.request),
    captureHead: null,
  })
  const result = await captured.reconcileCapture(record, { ...recapture, sealed: later })
  expect(result).toMatchObject({ kind: 'accepted', epoch: pending.epoch })
  if (result.kind === 'accepted') expect(result.leafDigest).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(builds).toHaveBeenCalledTimes(1)
  builds.mockRestore()
  expect(record.candidate).toEqual(before)
  expect(record.requestKey).toEqual(s.requestKey)
})

test('factories bind source, owner and attested bytes before restoring and reject a forged tuple', async () => {
  const s = await capturedFixture()
  const { buildRecoveryCandidate, restoreRecoveryCandidate } = recovery
  const { decodeCapturedRecoveryCandidate, encodeCapturedRecoveryCandidate } = await import(
    '../src/recovery-codec.js'
  )
  const pending = await buildRecoveryCandidate({ ...s, environment: s.environment })
  if (pending === null || 'renewalRequired' in pending) throw new Error('Expected candidate')
  const bytes = pending.serialize()
  const snapshot = decodeCapturedRecoveryCandidate(bytes, s.requestKey)
  const restore = (candidate: Uint8Array) =>
    restoreRecoveryCandidate({
      source: s.source,
      candidate,
      requestKey: s.requestKey,
      environment: s.environment,
    })
  await expect(
    restore(
      encodeCapturedRecoveryCandidate(
        { ...snapshot, attestedReply: new Uint8Array([1]) },
        s.requestKey,
      ),
    ),
  ).rejects.toThrow('attestation')
  await expect(
    restoreRecoveryCandidate({
      source: s.source,
      candidate: bytes,
      requestKey: s.requestKey,
      environment: { ...s.environment, identity: s.responder.identity },
    }),
  ).rejects.toThrow('environment')
  await expect(
    restore(
      encodeCapturedRecoveryCandidate(
        { ...snapshot, boundCommit: { position: 'p', commitDigest: 'd', tag: 'forged' } },
        s.requestKey,
      ),
    ),
  ).rejects.toThrow('tag')
})

test.each(['identity', 'incarnation', 'trust'] as const)(
  'captured restoration and acceptance refuse a different valid source origin: %s',
  async (field) => {
    const s = await capturedFixture()
    const pending = await recovery.buildRecoveryCandidate(s)
    if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    const { validateRecoverySource } = await import('../src/recovery-codec.js')
    const { recoveryTrustDigest } = await import('../src/recovery-trust-digest.js')
    const changed = {
      ...s.source,
      key: { ...s.source.key },
      identity: field === 'identity' ? s.source.trust.installed : null,
      trust: { ...s.source.trust, installed: { ...s.source.trust.installed } },
    }
    if (field === 'incarnation') {
      changed.key.incarnation++
      changed.trust.installed.incarnation++
    }
    if (field === 'trust') changed.trust.installed.epoch++
    changed.trustDigest = recoveryTrustDigest(changed.trust)
    expect(validateRecoverySource(changed)).toEqual(changed)
    await expect(
      recovery.restoreRecoveryCandidate({
        source: changed,
        candidate: pending.serialize(),
        requestKey: s.requestKey,
        environment: s.environment,
      }),
    ).rejects.toThrow('origin mismatch')
    const { asLogPosition } = await import('@kumiai/rpc')
    await expect(
      pending.onAccepted(
        changed,
        {
          ...pending.target,
          position: asLogPosition('p'),
          payloadDigest: 'payload',
          verdict: new Uint8Array([1]),
        },
        () => ({ mutationID: 'switch', changes: {} }),
      ),
    ).rejects.toThrow('source mismatch')
    expect(s.accepted).toHaveLength(0)
  },
)

test('captured preparation under a local safety hold returns null without building', async () => {
  const s = await capturedFixture()
  s.readSource.mockClear()
  const { recoveryUnavailableEventID } = await import('@kumiai/rpc')
  await s.control.apply(
    {
      recoveryUnavailable: {
        ...s.control.key,
        id: recoveryUnavailableEventID(s.control.key),
        kind: 'group:recovery-unavailable',
        reason: 'trust-unreadable',
      },
    },
    'held-apply',
  )
  const builds = vi.spyOn(Mls, 'joinGroupExternal')
  try {
    expect(
      await s.port.capturedRecovery?.applyRecovery(s.sealed, s.requestID, s.requestKey),
    ).toBeNull()
    expect(builds).not.toHaveBeenCalled()
    expect(s.readSource).not.toHaveBeenCalled()
  } finally {
    builds.mockRestore()
  }
})

test.each(['targetID', 'topicID'] as const)(
  'captured preparation refuses an empty %s before building',
  async (field) => {
    const s = await capturedFixture()
    const builds = vi.spyOn(Mls, 'joinGroupExternal')
    try {
      await expect(
        recovery.buildRecoveryCandidate({
          ...s,
          target: { ...s.target, [field]: '' },
        }),
      ).rejects.toThrow('Invalid recovery target')
      expect(builds).not.toHaveBeenCalled()
    } finally {
      builds.mockRestore()
    }
  },
)

test('captured preparation refuses a sealed non-GroupInfo reply before building', async () => {
  const s = await capturedFixture()
  const pending = await recovery.buildRecoveryCandidate(s)
  if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
  const sealed = await attestInfo(s, s.request, pending.commit)
  expect(await recovery.buildRecoveryCandidate({ ...s, sealed })).toBeNull()
  // Exercise the factory's own wireformat check independently of the authenticator's precheck.
  const authenticated = vi.spyOn(Mls, 'authenticateRecoveryReply').mockResolvedValue({
    groupInfo: pending.commit,
    ledger: [],
    signer: s.responder.identity.id,
    captureHead: null,
    groupInfoAuthenticator: s.responder.handle.state.keySchedule.epochAuthenticator,
  })
  const builds = vi.spyOn(Mls, 'joinGroupExternal')
  try {
    expect(await recovery.buildRecoveryCandidate({ ...s, sealed })).toBeNull()
    expect(builds).not.toHaveBeenCalled()
  } finally {
    builds.mockRestore()
    authenticated.mockRestore()
  }
})

test.each([
  'authenticator',
  'other fresh leaf',
  'later absent',
  'applied then removed',
  'confirmed then removed',
  'group',
  'origin',
  'held',
  'missing trust',
  'transient',
  'control transient',
] as const)('recapture classifies authenticated state without building: %s', async (row) => {
  const s = await capturedFixture()
  const captured = s.port.capturedRecovery
  if (captured === undefined) throw new Error('Missing captured port')
  const pending = await captured.applyRecovery(s.sealed, s.requestID, s.requestKey)
  if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
  const { capturedRecord } = await import('./fixtures/captured-recovery.js')
  const record = capturedRecord(pending, s.request, s.requestKey, s.requestID)
  let responder = s.responder.handle
  let requestTrust = s.source.trust
  let expected: { kind: string; epoch?: number; leafDigest?: unknown; reason?: string } = {
    kind: 'retry',
  }
  if (row === 'authenticator') {
    expected = { kind: 'retry', reason: 'capture-authenticator-disagreement' }
    responder = await Mls.restoreGroup({
      state: Mls.decodeClientState(Mls.encodeClientState(responder.state)) ?? responder.state,
      credential: responder.credential,
      ledgerEntries: responder.ledgerTokens,
    })
    responder.state.keySchedule.epochAuthenticator.fill(0)
  }
  if (row === 'other fresh leaf') {
    const other = await captured.applyRecovery(s.sealed, s.requestID, s.requestKey)
    if (other === null || 'renewalRequired' in other) throw new Error('Missing other candidate')
    expect(other.commit).not.toEqual(pending.commit)
    await responder.processMessage({ message: other.commit })
    expected = { kind: 'unapplied-later', epoch: pending.epoch, leafDigest: expect.any(String) }
  }
  if (row === 'later absent') {
    responder = (await Mls.commitKeyRotation(responder)).newGroup
    expected = { kind: 'unapplied-later', epoch: pending.epoch, leafDigest: expect.any(String) }
  }
  if (row === 'confirmed then removed') {
    const { asLogPosition } = await import('@kumiai/rpc')
    record.position = asLogPosition('accepted-X')
    const key = await pending.confirmationKey({
      position: record.position,
      commitDigest: record.digest,
    })
    record.verdict = await sealRecoveryVerdict({
      group: responder,
      identity: s.responder.identity,
      request: new TextDecoder().decode(s.request),
      verdict: {
        groupID: s.source.key.groupID,
        requestID: s.requestID,
        position: record.position,
        commitDigest: record.digest,
        verdict: 'confirmed',
        epoch: pending.epoch,
        tag: Mls.confirmationTag({ key, requestID: s.requestID }),
      },
    })
    record.stage = 'confirmed'
    record.candidate = pending.serialize()
  }
  if (row === 'applied then removed' || row === 'confirmed then removed') {
    await responder.processMessage({ message: pending.commit })
    await s.real.committer.handle.processMessage({ message: pending.commit })
    const index = s.real.committer.handle.findMemberLeafIndex(s.member.identity.id)
    if (index === undefined) throw new Error('Missing recovered member')
    const removed = await Mls.removeMember({ group: s.real.committer.handle, leafIndex: index })
    await responder.processMessage({ message: removed.commitMessage })
    const { decodeCapturedRecoveryCandidate } = await import('../src/recovery-codec.js')
    const { leafBytes } = await import('../src/recovery-public-state.js')
    const saved = decodeCapturedRecoveryCandidate(record.candidate, record.requestKey)
    const freshLeaf = saved.state.ratchetTree[saved.state.privatePath.leafIndex * 2]
    expected = {
      kind: 'unapplied-later',
      epoch: pending.epoch + 1,
      leafDigest: toB64U(sha256(leafBytes(saved.state, freshLeaf))),
    }
  }
  if (row === 'group') {
    const { createRealGroup } = await import('./fixtures/real-group.js')
    const other = await createRealGroup(2, 'different-capture-group', [
      s.member.identity,
      s.responder.identity,
    ])
    const member = other.members[1]
    const requester = other.members[0]
    if (member === undefined || requester === undefined) throw new Error('Missing other responder')
    responder = member.handle
    requestTrust = recoveryTrustFor(
      requester.handle,
      { groupID: responder.groupID, incarnation: 1 },
      null,
    )
  }
  const fresh = await recovery.createRecoveryRequestFromTrust({
    trust: requestTrust,
    identity: s.member.identity,
    requestID: 'recapture',
  })
  // A member can attest post-removal public state despite the normal responder's membership policy.
  const originalFind = responder.findMemberLeafIndex
  if (row === 'applied then removed' || row === 'confirmed then removed')
    responder.findMemberLeafIndex = (did) => (did === s.member.identity.id ? 0 : originalFind(did))
  let sealed: Uint8Array
  try {
    sealed = await sealCapturedGroupInfo({
      group: responder,
      identity: s.responder.identity,
      request: new TextDecoder().decode(fresh.request),
      captureHead: null,
    })
  } finally {
    responder.findMemberLeafIndex = originalFind
  }
  if (row === 'origin')
    record.source = { ...record.source, stateVersion: record.source.stateVersion + 1 }
  if (row === 'held') {
    const { recoveryUnavailableEventID } = await import('@kumiai/rpc')
    await s.control.apply(
      {
        recoveryUnavailable: {
          ...s.control.key,
          id: recoveryUnavailableEventID(s.control.key),
          kind: 'group:recovery-unavailable',
          reason: 'trust-unreadable',
        },
      },
      'held-capture',
    )
    expected = { kind: 'held' }
  }
  if (row === 'missing trust') {
    const { GroupUnavailableError } = await import('../src/persistence-errors.js')
    s.readSource.mockRejectedValue(new GroupUnavailableError({ reason: 'recovery-unavailable' }))
    expected = { kind: 'held' }
  }
  if (row === 'transient') {
    const { GroupUnavailableError } = await import('../src/persistence-errors.js')
    s.readSource.mockRejectedValue(new GroupUnavailableError({ reason: 'restore-pending' }))
  }
  if (row === 'control transient') {
    const { StorageOutcomeUnknownError } = await import('@kumiai/rpc')
    vi.spyOn(s.control, 'load').mockRejectedValue(
      new StorageOutcomeUnknownError('Control unavailable'),
    )
  }
  const before = record.candidate.slice()
  const builds = vi.spyOn(Mls, 'joinGroupExternal')
  try {
    if (row === 'origin') {
      await expect(
        captured.reconcileCapture(record, {
          sealed,
          requestID: 'recapture',
          requestKey: fresh.requestKey,
          epochFloor: null,
        }),
      ).rejects.toThrow('association')
      return
    }
    expect(
      await captured.reconcileCapture(record, {
        sealed,
        requestID: 'recapture',
        requestKey: fresh.requestKey,
        epochFloor: null,
      }),
    ).toEqual(expected)
    expect(builds).not.toHaveBeenCalled()
    expect(record.candidate).toEqual(before)
    expect(record.requestKey).toEqual(s.requestKey)
  } finally {
    builds.mockRestore()
  }
})

test.each(['built', 'restored'] as const)(
  'a refused captured binding is not reused by another attempt in the same environment: %s',
  async (kind) => {
    const s = await fixture()
    const { recoveryTrustDigest } = await import('../src/recovery-trust-digest.js')
    const other = lifecycle.agent(44)
    const bundle = await Mls.createKeyPackageBundle({
      identity: other,
      controller: await lifecycle.bindingFor(other),
    })
    const { invite } = await Mls.createInvite({
      group: s.group,
      identity: s.identity,
      recipientDID: other.id,
    })
    const group = (
      await Mls.commitInvite({ group: s.group, keyPackage: bundle.publicPackage, invite })
    ).newGroup
    const trust = recoveryTrustFor(group, { groupID: group.groupID, incarnation: 1 }, null)
    const source = {
      key: { groupID: trust.groupID, incarnation: 1 },
      stateVersion: 1,
      lifetimeRevision: 1,
      identity: trust.installed,
      trust: trust,
      trustDigest: recoveryTrustDigest(trust),
    }
    let asked = 0
    const environment = {
      identity: s.identity,
      options: {},
      accept: async () => {},
      recoveryBinding: async () => {
        asked++
        return null
      },
    }
    const held = await recovery.createRecoveryRequestFromTrust({
      trust: trust,
      identity: s.identity,
      requestID: 'binding',
    })
    const sealed = await sealCapturedGroupInfo({
      group,
      identity: s.identity,
      request: new TextDecoder().decode(held.request),
      captureHead: null,
    })
    const input = {
      source,
      sealed,
      requestID: 'binding',
      requestKey: held.requestKey,
      environment,
      target: { targetID: 'hub', topicID: 'topic' },
    }
    const first = await recovery.buildRecoveryCandidate(input)
    if (first === null || 'renewalRequired' in first) throw new Error('Expected bound candidate')
    const marked =
      kind === 'restored'
        ? await recovery.restoreRecoveryCandidate({
            source,
            candidate: first.serialize(),
            requestKey: held.requestKey,
            environment,
          })
        : first
    marked.markBindingUnusable()
    expect(await recovery.buildRecoveryCandidate(input)).toEqual({ renewalRequired: true })
    expect(asked).toBe(1)
  },
)

test.each(['empty', 'complete', 'partial', 'stale', 'missing head'] as const)(
  'controllerless captured switch accepts empty or complete ledgers and refuses others: %s',
  async (ledger) => {
    const s = await capturedFixture()
    const { createRegistryFixture, registryFixtureRestore } = await import('./fixtures/registry.js')
    const { createFixtureRegistry } = await import('./fixtures/registry-restoration.js')
    const fixture = await createRegistryFixture({
      identity: s.member.identity,
      mode: 'real-mls',
      setup: 'empty',
      groupID: s.source.key.groupID,
    })
    const owner = createFixtureRegistry({
      persistence: fixture.device,
      providerID: fixture.device.providerID,
      packages: fixture.packages,
      recovery: fixture.environment,
      restore: registryFixtureRestore(fixture),
      restoreCandidate: async () => {
        throw new Error('Unexpected candidate restoration')
      },
    })
    try {
      await fixture.installRows({
        key: s.source.key,
        trust: s.source.trust,
        state: {
          ...s.source.key,
          version: 1,
          deleted: false,
          terminal: false,
          epoch: Number(s.member.handle.epoch),
          epochAuthenticator: s.member.handle.state.keySchedule.epochAuthenticator,
          state: Mls.encodeClientState(s.member.handle.state),
          credential: s.member.handle.credential,
          ledger: s.member.handle.ledgerTokens,
          senderHWM: 0,
        },
      })
      Object.assign(s.source, await owner.recoverySource(s.source.key.groupID))
      const extra = lifecycle.agent(45)
      const bundle = await Mls.createKeyPackageBundle({ identity: extra })
      const { invite } = await Mls.createInvite({
        group: s.real.committer.handle,
        identity: s.real.committer.identity,
        recipientDID: extra.id,
        permission: 'member',
      })
      for (const token of invite.ledgerEntries)
        s.real.bodies.set(Mls.ledgerEntryDigest(token), token)
      const added = await Mls.commitInvite({
        group: s.real.committer.handle,
        keyPackage: bundle.publicPackage,
        invite,
      })
      await s.responder.handle.processMessage({ message: added.commitMessage })
      expect(s.source.trust.ledger).not.toEqual(s.responder.handle.ledgerTokens)
      const sealed = await sealCapturedGroupInfo({
        group: s.responder.handle,
        identity: s.responder.identity,
        request: new TextDecoder().decode(s.request),
        captureHead: 'advanced-head',
      })
      const captured = s.port.capturedRecovery
      if (captured === undefined) throw new Error('Missing captured port')
      const pending = await captured.applyRecovery(sealed, s.requestID, s.requestKey)
      if (pending === null || 'renewalRequired' in pending)
        throw new Error('Expected captured candidate')
      const {
        asLogPosition,
        digestAppliedCommit,
        encodeCommitFrame,
        encodeHandshakeFrame,
        HANDSHAKE_KIND,
      } = await import('@kumiai/rpc')
      const { confirmationTag } = await import('@kumiai/mls')
      const digest = digestAppliedCommit(pending.commit)
      const position = asLogPosition('accepted-X')
      const key = await pending.confirmationKey({ position, commitDigest: digest })
      const verdict = await sealRecoveryVerdict({
        group: s.responder.handle,
        identity: s.responder.identity,
        request: new TextDecoder().decode(s.request),
        verdict: {
          groupID: s.source.key.groupID,
          requestID: s.requestID,
          position,
          commitDigest: digest,
          verdict: 'confirmed',
          epoch: pending.epoch,
          tag: confirmationTag({ key, requestID: s.requestID }),
        },
      })
      const payload = encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit: pending.commit, sealedEntries: new Uint8Array() }),
      })
      const record = {
        format: 2 as const,
        id: 'X',
        publishID: 'X',
        stage: 'confirmed' as const,
        source: pending.source,
        target: pending.target,
        captureHead: pending.target.captureHead,
        searchFrom: pending.target.captureHead,
        expectedHead: pending.target.captureHead,
        trigger: 'automatic' as const,
        authorisationID: null,
        switchMutationID: 'switch-X',
        destinationKey: null,
        payload,
        payloadDigest: digestAppliedCommit(payload),
        digest,
        requestID: s.requestID,
        request: s.request,
        requestKey: s.requestKey,
        candidate: pending.serialize(),
        candidateIdentity: pending.candidateIdentity,
        epochAfter: pending.epoch,
        ledgerBefore: s.source.trust.ledger,
        position,
        verdict,
      }
      const proof = { ...pending.target, position, payloadDigest: record.payloadDigest, verdict }
      await pending.onAccepted(s.source, proof, () => ({ mutationID: 'switch-X', changes: {} }))
      const args = s.accepted[0] as [{ id: string }, unknown] | undefined
      if (args === undefined) throw new Error('Missing delegated candidate')
      expect(Object.keys(args[0])).toEqual(['id'])
      const snapshot = recoveryCodec.decodeCapturedRecoveryCandidate(record.candidate, s.requestKey)
      expect(snapshot.replyLedger).toEqual([])
      const tokens = s.responder.handle.ledgerTokens
      const selected =
        ledger === 'complete' || ledger === 'missing head'
          ? tokens
          : ledger === 'partial'
            ? tokens.slice(1)
            : ledger === 'stale'
              ? s.source.trust.ledger
              : []
      const candidate = await Mls.restoreGroup({
        state: snapshot.state,
        credential: s.source.trust.credential,
        ledgerEntries: selected,
        options: fixture.environment.options,
      })
      if (ledger === 'missing head') {
        const { decodeCapturedRecoveryCandidate, encodeCapturedRecoveryCandidate } = await import(
          '../src/recovery-codec.js'
        )
        candidate.state.groupContext.extensions = candidate.state.groupContext.extensions.filter(
          (extension) => extension.extensionType !== Mls.LEDGER_HEAD_EXTENSION_TYPE,
        )
        const snapshot = decodeCapturedRecoveryCandidate(record.candidate, s.requestKey)
        record.candidate = encodeCapturedRecoveryCandidate(
          { ...snapshot, state: candidate.state },
          s.requestKey,
        )
        expect(Mls.readLedgerHead(candidate)).toBeNull()
      }
      await registerFixtureRequest(fixture, record, owner)
      await fixture.installRows({ key: s.source.key, control: { putRejoin: record } })
      const before = await fixture.inspectRows()
      let writes = 0
      fixture.onPhase('work', () => {
        writes++
      })
      const switched = switchRecovery(owner, candidate, {
        source: await owner.recoverySource(s.source.key.groupID),
        rejoinID: record.id,
        proof,
        write: {
          mutationID: 'switch-X',
          source: { rejoinID: record.id },
          destination: { control: { cursor: { position, epoch: pending.epoch } } },
        },
      })
      if (ledger === 'missing head') {
        await expect(switched).rejects.toMatchObject({ reason: 'candidate' })
        expect(writes).toBe(0)
        expect(await fixture.inspectRows()).toEqual(before)
        return
      }
      const destination = await switched
      expect(destination.incarnation).toBe(s.source.key.incarnation + 1)
      const access = await owner.access(s.source.key.groupID)
      expect((await access.read()).ledger).toEqual([])
      const commands = controlCommands(access)
      if (commands === undefined) throw new Error('Missing managed control commands')
      if (ledger === 'empty' || ledger === 'partial' || ledger === 'stale') {
        const beforeBootstrap = await fixture.inspectRows()
        await expect(
          commands.execute('ledger.bootstrap', [ledger === 'empty' ? tokens.slice(1) : selected]),
        ).rejects.toThrow()
        expect(await fixture.inspectRows()).toEqual(beforeBootstrap)
        await commands.execute('ledger.bootstrap', [tokens])
      } else await commands.execute('ledger.bootstrap', [selected])
      expect((await access.read()).ledgerComplete).toBe(true)
      expect((await access.read()).ledger).toEqual(tokens)
      const saved = await fixture.device.groups.loadState(destination)
      if (saved === null || saved.deleted) throw new Error('Missing destination state')
      expect(saved.ledger).toEqual(tokens)
    } finally {
      await owner.dispose()
      await fixture.close()
    }
  },
)

test('capture below oldest retained fact stays target-behind', () => {
  const facts = Array.from({ length: 8 }, (_, index) => ({
    epoch: index + 13,
    confirmedTranscriptHash: `own-${index + 13}`,
  }))
  expect(
    forkCaptureTranscriptPermitted({
      splitEpoch: 10,
      epoch: 12,
      confirmedTranscriptHash: 'continuing-12',
      facts,
    }),
  ).toBe(false)
})

test.each([
  { epoch: 9, splitEpoch: 10, transcript: 'other-9', allowed: false },
  { epoch: 12, splitEpoch: 10, transcript: 'other-12', allowed: false },
  { epoch: 13, splitEpoch: 10, transcript: 'own-13', allowed: false },
  { epoch: 13, splitEpoch: 10, transcript: 'other-13', allowed: true },
  { epoch: 21, splitEpoch: 10, transcript: 'other-21', allowed: true },
])(
  'authenticated capture boundary: $epoch/$transcript',
  ({ epoch, splitEpoch, transcript, allowed }) => {
    const facts = [9, 10, 11, 13, 20].map((epoch) => ({
      epoch,
      confirmedTranscriptHash: `own-${epoch}`,
    }))
    expect(
      forkCaptureTranscriptPermitted({
        splitEpoch,
        epoch,
        confirmedTranscriptHash: transcript,
        facts,
      }),
    ).toBe(allowed)
  },
)

test('recapture GroupInfo verification uses the configured signature provider', async () => {
  const s = await capturedFixture()
  const pending = await recovery.buildRecoveryCandidate(s)
  if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
  const { capturedRecord } = await import('./fixtures/captured-recovery.js')
  const record = capturedRecord(pending, s.request, s.requestKey, s.requestID)
  let checkingGroupInfo = false
  const verify = vi.fn(async (item: Parameters<typeof nobleCrypto.verify>[0]) => {
    return checkingGroupInfo ? false : nobleCrypto.verify(item)
  })
  const original = recoveryPublicState.verifyOfferedGroupInfo
  const offered = vi
    .spyOn(recoveryPublicState, 'verifyOfferedGroupInfo')
    .mockImplementation(async (...args) => {
      checkingGroupInfo = true
      try {
        return await original(...args)
      } finally {
        checkingGroupInfo = false
      }
    })
  try {
    expect(
      await recovery.reconcileRecoveryCapture({
        ...s,
        record,
        reply: {
          sealed: s.sealed,
          requestID: s.requestID,
          requestKey: s.requestKey,
          epochFloor: null,
        },
        environment: {
          ...s.environment,
          options: { crypto: { ...nobleCrypto, verify } },
        },
      }),
    ).toEqual({ kind: 'retry' })
    expect(offered).toHaveBeenCalled()
    expect(verify.mock.results.some((result) => result.type === 'return')).toBe(true)
    expect(
      await Promise.all(
        verify.mock.results.flatMap((result) => (result.type === 'return' ? [result.value] : [])),
      ),
    ).toContain(false)
  } finally {
    offered.mockRestore()
  }
})

import { audienceConfirmation } from '@kokuin/capability'
import {
  type AddEvent,
  type ControllerLog,
  createAdd,
  createRemove,
  createReset,
  createRotate,
  digestOf,
  epochHeads,
  keyTarget,
  type SignedEvent,
  snapshotOf,
} from '@kokuin/controller'
import {
  createSigningIdentity as createWriteIdentity,
  encodePublicKey,
  type MultiKeyIdentity,
  normalizeDID,
  stringifyToken,
} from '@kokuin/token'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import { asControllerLog, foldControllerLog } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import { createGroup } from '../src/group-create.js'
import type { GroupHandle } from '../src/group-handle.js'
import { HISTORY_HORIZON, historySize } from '../src/history.js'
import {
  type AssertRecoveryBindingParams,
  type AssertReplacementBindingParams,
  assertRecoveryBinding,
  assertReplacementBinding,
  attestedTreeTime,
  recordedController,
} from '../src/lifecycle.js'
import type { ControllerProjection, DeviceRecord } from '../src/registry.js'
import {
  bindingTokens,
  fixtureOptions,
  fixtureToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import {
  buildEpoch,
  type Epoch,
  type EpochMember,
  saturatedRegistry,
} from './fixtures/controller-epoch.js'
import { fixtureHead } from './fixtures/controller-head.js'
import { agent, timedBinding } from './fixtures/lifecycle-pipeline.js'

vi.mock('../src/history.js', async (importOriginal) => {
  const history = await importOriginal<typeof import('../src/history.js')>()
  return { ...history, historySize: vi.fn(history.historySize) }
})

const kinds = ['capability', 'parent', 'holder', 'membership'] as const
type Kind = (typeof kinds)[number]

let epoch: Epoch
let known: EpochMember
let missing: EpochMember

beforeAll(async () => {
  epoch = await buildEpoch({ members: 3 })
  const [first, second] = epoch.members
  if (first == null || second == null) throw new Error('Missing members')
  known = first
  missing = second
})

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function knownLog(): ControllerLog {
  return { chain: [epoch.inception], events: [known.event] }
}

async function headOf(log: ControllerLog) {
  const folded = await foldControllerLog({ did: epoch.did, log })
  if (!folded.ok) throw new Error(folded.reason)
  return folded.head
}

type GrantParams = {
  identity: MultiKeyIdentity
  member: EpochMember
  iat?: number
  exp?: number
  generation?: number
}

async function memberGrant({
  identity,
  member,
  iat = 120,
  exp = 900,
  generation = 0,
}: GrantParams): Promise<string> {
  return rememberToken(
    stringifyToken(
      await member.identity.signAuthorityToken({
        embedLongForm: true,
        payload: {
          sub: epoch.did,
          aud: identity.id,
          act: 'authenticate',
          res: 'kumiai/mls-leaf',
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.writeKey.publicKey }),
          iat,
          exp,
          mbr: { add: member.add, g: generation },
        },
      }),
    ),
  )
}

type ReplacementParams = {
  kind: Kind
  identity: MultiKeyIdentity
  member?: EpochMember
  iat?: number
  exp?: number
  generation?: number
  prefix?: Array<SignedEvent>
}

async function replacement({
  kind,
  identity,
  member = missing,
  iat = 120,
  exp = 900,
  generation = 0,
  prefix = [epoch.inception],
}: ReplacementParams): Promise<ControllerBinding> {
  const base = { id: epoch.did, head: fixtureHead(prefix) }
  if (kind === 'membership') return { ...base, member: { add: member.add, g: generation }, iat }
  const grant = { member, iat, exp, generation }
  if (kind === 'capability')
    return { ...base, capabilityDigest: await memberGrant({ ...grant, identity }) }
  const trusted = await agent(71)
  const root = async (audience: MultiKeyIdentity) =>
    (await timedBinding({ identity: audience, iat, exp: 1000 })).capabilityDigest
  const parent =
    kind === 'parent'
      ? await memberGrant({ ...grant, exp: 1000, identity: trusted })
      : await root(trusted)
  const child = await timedBinding({
    identity,
    issuer: trusted,
    parent: fixtureToken(parent),
    iat,
    exp,
  })
  return {
    ...base,
    capabilityDigest: child.capabilityDigest,
    holderGrantDigest:
      kind === 'holder'
        ? await memberGrant({ ...grant, exp: 1000, identity })
        : await root(identity),
  }
}

type SetupParams = {
  kind?: Kind
  log?: ControllerLog
  iat?: number
  identity?: MultiKeyIdentity
}

async function setup({
  kind = 'capability',
  log = knownLog(),
  iat = 100,
  ...rest
}: SetupParams = {}) {
  const identity = rest.identity ?? (kind === 'membership' ? missing.identity : await agent(41))
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'recovery-binding-deferral',
      controller: await timedBinding({ identity, iat, exp: 950 }),
      controllerLog: log,
    }),
  )
  return { group, identity }
}

function changeProjection(group: GroupHandle, change: Partial<ControllerProjection>): void {
  const controllers = group.registry.controllers as Map<string, ControllerProjection>
  const did = normalizeDID(epoch.did)
  const projection = controllers.get(did)
  if (projection == null) throw new Error('Missing projection')
  controllers.set(did, { ...projection, ...change })
}

function deny(group: GroupHandle, did: string, record: Partial<DeviceRecord> = {}): void {
  const devices = group.registry.devices as Map<string, DeviceRecord>
  devices.set(normalizeDID(did), {
    controller: normalizeDID(epoch.did),
    status: 'revoked',
    ...record,
  })
}

function check(params: Omit<AssertRecoveryBindingParams, 'now'>) {
  return assertRecoveryBinding({
    now: Date.now,
    capabilityTokens: bindingTokens(params.controller),
    ...params,
  })
}

test.each(kinds)(
  'a membership missing in the recorded log is put off only on request: %s',
  async (kind) => {
    const { group, identity } = await setup({ kind })
    const controller = await replacement({ kind, identity })
    await expect(check({ group, identity, controller })).rejects.toMatchObject({
      detail: 'member-unavailable',
    })
    await expect(check({ group, identity, controller, deferMissingMember: true })).resolves.toEqual(
      { deferred: true },
    )
  },
)

test('an event that ingest drops is missing in the recorded log', async () => {
  const add: SignedEvent<AddEvent> = { ...missing.event, sigs: [] }
  const { group, identity } = await setup({ log: { ...knownLog(), events: [known.event, add] } })
  const recorded = group.registry.controllers.get(normalizeDID(epoch.did))?.recordedLog
  expect(recorded?.events.map(({ event }) => digestOf(event))).toEqual([known.add])
  const controller = await replacement({ kind: 'capability', identity })
  await expect(check({ group, identity, controller })).rejects.toMatchObject({
    detail: 'member-unavailable',
  })
  await expect(check({ group, identity, controller, deferMissingMember: true })).resolves.toEqual({
    deferred: true,
  })
})

test('a missing holder member is put off behind a known primary member', async () => {
  const { group, identity } = await setup({ kind: 'parent' })
  const controller = {
    ...(await replacement({ kind: 'parent', identity, member: known })),
    holderGrantDigest: await memberGrant({ identity, member: missing, exp: 1000 }),
  }
  await expect(check({ group, identity, controller })).rejects.toMatchObject({
    reason: 'LEAF_BINDING_INVALID',
  })
  await expect(check({ group, identity, controller, deferMissingMember: true })).resolves.toEqual({
    deferred: true,
  })
})

test.each(kinds)('a known membership is judged in full: %s', async (kind) => {
  const { group, identity } = await setup({ kind, iat: 0, log: epoch.log })
  const controller = await replacement({ kind, identity })
  for (const deferMissingMember of [false, true])
    await expect(check({ group, identity, controller, deferMissingMember })).resolves.toEqual({
      deferred: false,
    })
})

describe('every other unavailable case stays an error', () => {
  function removedDetail(kind: Kind): string {
    return kind === 'holder' ? 'holder-evidence-mismatch' : 'member-removed'
  }

  async function expectBoth(
    params: Omit<AssertRecoveryBindingParams, 'now' | 'deferMissingMember'>,
    expected: Record<string, unknown>,
  ) {
    for (const deferMissingMember of [false, true])
      await expect(check({ ...params, deferMissingMember })).rejects.toMatchObject(expected)
  }

  test.each(kinds)('removed member: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    changeProjection(group, {
      removedMembers: new Map([
        [missing.add, { did: missing.identity.id, gen: 0, proofRef: { event: 'removal' } }],
      ]),
    })
    await expectBoth(
      { group, identity, controller: await replacement({ kind, identity }) },
      { detail: removedDetail(kind) },
    )
  })

  test('member removed by an event of the recorded log', async () => {
    const removal = await createRemove({
      did: epoch.did,
      head: epoch.head,
      parents: await epochHeads({ did: epoch.did, log: epoch.log }),
      signer: epoch.root,
      add: missing.add,
    })
    const { group, identity } = await setup({
      log: { chain: epoch.log.chain, events: [...epoch.log.events, removal] },
    })
    await expectBoth(
      { group, identity, controller: await replacement({ kind: 'capability', identity }) },
      { detail: 'member-removed' },
    )
  })

  test.each(['tombstone', 'earlier state', 'rejected event'] as const)(
    'member that the log names in a %s',
    async (place) => {
      const state = await headOf(epoch.log)
      const settle = await createRotate({
        seed: epoch.seed,
        profile: 0,
        did: epoch.did,
        prior: epoch.inception.event,
        state,
        snapshot: snapshotOf({ state }),
      })
      const { group, identity } = await setup()
      let log: ControllerLog
      if (place === 'rejected event') {
        const add: SignedEvent<AddEvent> = { ...missing.event, sigs: [] }
        log = { ...knownLog(), events: [known.event, add] }
      } else if (place === 'tombstone') {
        const snapshot = snapshotOf({ state })
        const isMissing = ({ add }: { add: string }) => add === missing.add
        const rotation = await createRotate({
          seed: epoch.seed,
          profile: 0,
          did: epoch.did,
          prior: epoch.inception.event,
          state,
          snapshot: {
            ...snapshot,
            members: snapshot.members.filter((member) => !isMissing(member)),
            removed: snapshot.members.filter(isMissing),
          },
        })
        log = { chain: [epoch.inception, rotation], events: [] }
        const folded = await foldControllerLog({ did: epoch.did, log })
        if (!folded.ok) throw new Error(folded.reason)
        expect(folded.states.some(({ members }) => members.has(missing.add))).toBe(false)
        expect(folded.head.tombstones?.has(missing.add)).toBe(true)
      } else {
        const settled = await headOf({ chain: [epoch.inception, settle], events: [] })
        const snapshot = snapshotOf({ state: settled })
        const members = snapshot.members.filter(({ add }) => add !== missing.add)
        const next = await createRotate({
          seed: epoch.seed,
          profile: 0,
          did: epoch.did,
          prior: settle.event,
          state: settled,
          snapshot: { ...snapshot, members },
        })
        log = { chain: [epoch.inception, settle, next], events: [] }
      }
      expect((await headOf(log)).members.has(missing.add)).toBe(false)
      changeProjection(group, { recordedLog: log })
      await expectBoth(
        { group, identity, controller: await replacement({ kind: 'capability', identity }) },
        { detail: 'member-unavailable' },
      )
    },
  )

  test('a member that the log names without a usable authority key', async () => {
    const signing = createWriteIdentity({ privateKey: new Uint8Array(32).fill(45) })
    const add = await createAdd({
      seed: epoch.seed,
      profile: 0,
      did: epoch.did,
      head: await headOf(knownLog()),
      parents: await epochHeads({ did: epoch.did, log: knownLog() }),
      member: {
        did: signing.id,
        key: encodePublicKey({ publicKey: signing.publicKey, alg: 'EdDSA' }),
        lease: 1000,
      },
    })
    const log = { ...knownLog(), events: [known.event, add] }
    expect((await headOf(log)).members.has(digestOf(add.event))).toBe(false)
    const { group, identity } = await setup()
    changeProjection(group, { recordedLog: log })
    const member = { ...missing, add: digestOf(add.event) }
    await expectBoth(
      { group, identity, controller: await replacement({ kind: 'capability', identity, member }) },
      { detail: 'member-unavailable' },
    )
  })

  test.each(kinds)('membership of another generation: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    await expectBoth(
      { group, identity, controller: await replacement({ kind, identity, generation: 1 }) },
      { detail: removedDetail(kind) },
    )
  })

  test.each(kinds)('no recorded log: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    changeProjection(group, { recordedLog: undefined })
    await expectBoth(
      { group, identity, controller: await replacement({ kind, identity }) },
      { detail: 'member-unavailable' },
    )
  })

  test('a log that does not fold', async () => {
    const { group, identity } = await setup()
    changeProjection(group, {
      recordedLog: { ...knownLog(), chain: [{ ...epoch.inception, sigs: [] }] },
    })
    await expectBoth(
      { group, identity, controller: await replacement({ kind: 'capability', identity }) },
      { reason: 'LEAF_BINDING_INVALID', detail: 'controller-mismatch' },
    )
  })

  test.each([
    ['membership', 'is not put off', 'member-unavailable'],
    ['capability', 'fails at the cap on epoch events', 'epoch-cap'],
    ['holder', 'fails at the signature of the capability', 'signature-invalid'],
  ] as const)(
    'with a saturated log, a missing %s %s',
    async (kind, _outcome, detail) => {
      const absent = epoch.members[2]
      if (absent == null) throw new Error('Missing member')
      const { group, identity } = await setup({
        kind,
        ...(kind === 'membership' ? { identity: absent.identity } : {}),
      })
      const { controllers } = await saturatedRegistry()
      changeProjection(group, {
        recordedLog: controllers.get(normalizeDID(epoch.did))?.recordedLog,
      })
      await expectBoth(
        { group, identity, controller: await replacement({ kind, identity, member: absent }) },
        { detail },
      )
    },
    120_000,
  )

  test.each(kinds)('a prefix that is not contained: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    const state = await headOf(asControllerLog([epoch.inception]))
    const rotation = await createRotate({
      seed: epoch.seed,
      profile: 0,
      did: epoch.did,
      prior: epoch.inception.event,
      snapshot: snapshotOf({ state }),
    })
    const prefix = [epoch.inception, rotation]
    await expectBoth(
      { group, identity, controller: await replacement({ kind, identity, prefix }) },
      { detail: 'member-unavailable' },
    )
  })

  test.each(kinds)('a head that cannot be resolved: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    const controller = await replacement({ kind, identity })
    await expectBoth(
      {
        group,
        identity,
        controller: { ...controller, head: { sequence: 9, digest: digestOf({ unknown: true }) } },
      },
      { reason: 'CONTROLLER_HEAD_UNAVAILABLE' },
    )
  })
})

describe('a put-off membership does not hide', () => {
  type RefusalParams = Omit<AssertRecoveryBindingParams, 'now'> & {
    expected: Record<string, unknown>
  }

  async function refused({ expected, ...params }: RefusalParams) {
    await expect(check({ ...params, deferMissingMember: true })).rejects.toMatchObject(expected)
  }

  test.each(kinds)('an older issue time: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    const controller = await replacement({ kind, identity, iat: 90 })
    await refused({ group, identity, controller, expected: { detail: 'renewal-order' } })
  })

  test.each(['capability', 'parent', 'holder'] as const)('a denied issuer: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    deny(group, missing.did)
    const controller = await replacement({ kind, identity })
    await refused({ group, identity, controller, expected: { detail: 'denied-issuer' } })
  })

  test.each(kinds)('a denied device: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    deny(group, identity.id)
    const controller = await replacement({ kind, identity })
    await refused({ group, identity, controller, expected: { detail: 'denied-id' } })
  })

  test.each(kinds)('a changed key: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    const controller = await replacement({ kind, identity })
    const other = await agent(43)
    await refused({
      group,
      identity: { ...identity, writeKey: other.writeKey },
      controller,
      expected: { detail: 'identity-change' },
    })
  })

  test.each([
    ['capability', 'signature-invalid'],
    ['parent', 'signature-invalid'],
    ['holder', 'holder-evidence-mismatch'],
  ] as const)('an invalid signature: %s', async (kind, detail) => {
    const { group, identity } = await setup({ kind })
    const controller = await replacement({ kind, identity })
    const field = kind === 'holder' ? 'holderGrantDigest' : 'capabilityDigest'
    const token = fixtureToken(controller[field])
    const [header, payload, signature = ''] = token.split('.')
    const changed = `${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`
    await refused({
      group,
      identity,
      controller: { ...controller, [field]: rememberToken([header, payload, changed].join('.')) },
      expected: { detail },
    })
  })

  test.each(['capability', 'parent', 'holder'] as const)('a missing token: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    const controller = await replacement({ kind, identity })
    const tokens = bindingTokens(controller)
    for (const omitted of tokens)
      await refused({
        group,
        identity,
        controller,
        capabilityTokens: tokens.filter((token) => token !== omitted),
        expected: { reason: 'LEAF_BINDING_INVALID' },
      })
    await refused({
      group,
      identity,
      controller,
      capabilityTokens: [],
      expected: { detail: 'capability-missing' },
    })
  })

  test.each(['parent', 'holder'] as const)('holder evidence that differs: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    const controller = await replacement({ kind, identity })
    await refused({
      group,
      identity,
      controller: {
        ...controller,
        holderGrantDigest: await memberGrant({
          identity: await agent(43),
          member: missing,
          exp: 1000,
        }),
      },
      expected: { detail: 'holder-evidence-mismatch' },
    })
  })

  test.each(['capability', 'parent', 'membership'] as const)(
    'the cap on epoch events: %s',
    async (kind) => {
      const crowded = await buildEpoch({ members: 1, revokes: 32 })
      const { group, identity } = await setup({ kind, log: crowded.log })
      const controller = await replacement({ kind, identity })
      await refused({ group, identity, controller, expected: { detail: 'epoch-cap' } })
    },
  )

  test.each(['capability', 'parent', 'holder'] as const)(
    'a capability that expired at the old tree time: %s',
    async (kind) => {
      const { group, identity } = await setup({ kind })
      changeProjection(group, { timeFloor: 400 })
      const controller = await replacement({ kind, identity, exp: 300 })
      await refused({ group, identity, controller, expected: { reason: 'LEAF_LAPSED' } })
    },
  )

  test.each(kinds)('an oversized history: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    const controller = await replacement({ kind, identity })
    vi.mocked(historySize)
      .mockReturnValueOnce(HISTORY_HORIZON + 1)
      .mockReturnValueOnce(0)
    await refused({ group, identity, controller, expected: { detail: 'history-horizon' } })
  })

  test.each(['parent', 'holder'] as const)(
    'a removed member behind the other evidence: %s',
    async (kind) => {
      const { group, identity } = await setup({
        kind,
        log: { ...knownLog(), events: epoch.log.events.slice(0, 2) },
      })
      const absent = epoch.members[2]
      if (absent == null) throw new Error('Missing member')
      changeProjection(group, {
        removedMembers: new Map([
          [missing.add, { did: missing.identity.id, gen: 0, proofRef: { event: 'removal' } }],
        ]),
      })
      const primary = await replacement({
        kind: 'parent',
        identity,
        member: kind === 'parent' ? missing : absent,
      })
      const controller = {
        ...primary,
        holderGrantDigest: await memberGrant({
          identity,
          member: kind === 'parent' ? absent : missing,
          exp: 1000,
        }),
      }
      await refused({
        group,
        identity,
        controller,
        expected: { detail: 'member-removed' },
      })
    },
  )
})

async function treeTimeOf(group: GroupHandle): Promise<number> {
  return await attestedTreeTime({
    tokens: group.tokenLookup(),
    tree: group.members(),
    registry: group.registry,
    controllerID: epoch.did,
  })
}

test.each(['capability', 'parent', 'membership'] as const)(
  'a put-off membership does not fail on the tree time: %s',
  async (kind) => {
    const { group, identity } = await setup({ kind })
    expect(await treeTimeOf(group)).toBe(100)
    changeProjection(group, { timeFloor: 0 })
    const controller = await replacement({ kind, identity })
    await expect(check({ group, identity, controller, deferMissingMember: true })).resolves.toEqual(
      { deferred: true },
    )
  },
)

test('a known signer still cannot lower the tree time', async () => {
  const { group, identity } = await setup({ log: epoch.log })
  changeProjection(group, { timeFloor: 0 })
  expect(await treeTimeOf(group)).toBe(100)
  const controller = await replacement({ kind: 'capability', identity, member: known })
  for (const deferMissingMember of [false, true])
    await expect(check({ group, identity, controller, deferMissingMember })).rejects.toMatchObject({
      detail: 'effects-mismatch',
    })
})

describe('a replacement compared with the own leaf', () => {
  function compare(params: Omit<AssertReplacementBindingParams, 'capabilityTokens'>) {
    return assertReplacementBinding({
      capabilityTokens: bindingTokens(params.controller),
      ...params,
    })
  }

  test.each(kinds)('a newer binding passes whatever the group knows: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    changeProjection(group, { timeFloor: 400 })
    const controller = await replacement({ kind, identity, exp: 300 })
    await expect(
      compare({
        group,
        identity,
        controller: { ...controller, head: { sequence: 9, digest: digestOf({ unknown: true }) } },
      }),
    ).resolves.toBeUndefined()
  })

  test.each(kinds)('an older binding is refused: %s', async (kind) => {
    const { group, identity } = await setup({ kind })
    const controller = await replacement({ kind, identity, iat: 90 })
    await expect(compare({ group, identity, controller })).rejects.toMatchObject({
      detail: 'renewal-order',
    })
  })

  test('an older binding may replace one from a revoked issuer', async () => {
    const identity = await agent(41)
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'recovery-binding-deferral',
        controller: await replacement({ kind: 'parent', identity, member: known, iat: 100 }),
        controllerLog: knownLog(),
      }),
    )
    const controller = await timedBinding({ identity, iat: 90, exp: 900 })
    await expect(compare({ group, identity, controller })).rejects.toMatchObject({
      detail: 'renewal-order',
    })
    deny(group, (await agent(71)).id)
    await expect(compare({ group, identity, controller })).resolves.toBeUndefined()
  })

  test('another key or controller is refused', async () => {
    const { group, identity } = await setup()
    const controller = await replacement({ kind: 'capability', identity })
    const { writeKey } = await agent(43)
    for (const params of [
      { group, identity: { ...identity, writeKey }, controller },
      { group, identity, controller: { ...controller, id: known.identity.id } },
    ])
      await expect(compare(params)).rejects.toMatchObject({ detail: 'identity-change' })
  })

  test.each(['capability', 'parent', 'holder'] as const)(
    'an issuer that a reset removed is refused: %s',
    async (kind) => {
      const { group, identity } = await setup({ kind })
      const controller = await replacement({ kind, identity })
      deny(group, missing.did, { reason: 'reset' })
      await expect(compare({ group, identity, controller })).rejects.toMatchObject({
        detail: 'denied-issuer',
      })
    },
  )

  test.each(['capability', 'parent', 'holder'] as const)(
    'a grant signed by a key that the recorded log denies is refused: %s',
    async (kind) => {
      const { group, identity } = await setup({ kind })
      const controller =
        kind === 'capability'
          ? await timedBinding({ identity, iat: 120, exp: 900 })
          : await replacement({ kind: kind === 'parent' ? 'holder' : 'parent', identity })
      await expect(compare({ group, identity, controller })).resolves.toBeUndefined()
      const key = epoch.inception.event.k[0]
      if (key == null) throw new Error('Missing controller key')
      const rotate = async (chain: Array<SignedEvent>, deny: Array<string>) => {
        const state = await headOf({ chain, events: [] })
        const prior = chain.at(-1)
        if (prior == null) throw new Error('Missing chain event')
        const rotation = await createRotate({
          seed: epoch.seed,
          profile: 0,
          did: epoch.did,
          prior: prior.event,
          state,
          snapshot: { ...snapshotOf({ state }), deny },
        })
        return [...chain, rotation]
      }
      const chain = await rotate(await rotate([epoch.inception], []), [keyTarget(key)])
      changeProjection(group, { recordedLog: { chain, events: [] } })
      await expect(compare({ group, identity, controller })).rejects.toMatchObject({
        detail: 'denied-issuer',
      })
    },
  )
})

describe('the recorded controller', () => {
  test('a group without a controller has none', async () => {
    const identity = await agent(41)
    const { group } = await createGroup({
      now: Date.now,
      identity,
      groupID: 'without-controller',
    })
    expect(await recordedController(group)).toBeNull()
  })

  test('a missing or invalid log has no head', async () => {
    const { group } = await setup()
    changeProjection(group, { recordedLog: undefined, genFloor: 2 })
    expect(await recordedController(group)).toEqual({ head: null, generation: 2 })
    changeProjection(group, {
      recordedLog: { ...knownLog(), chain: [{ ...epoch.inception, sigs: [] }] },
    })
    expect(await recordedController(group)).toEqual({ head: null, generation: 2 })
    const controllers = group.registry.controllers as Map<string, ControllerProjection>
    controllers.clear()
    expect(await recordedController(group)).toEqual({ head: null, generation: 0 })
  })

  test('a recorded log gives the last chain event and the larger generation', async () => {
    const { group } = await setup()
    const inception = { sequence: 0, digest: digestOf(epoch.inception.event) }
    expect(await recordedController(group)).toEqual({ head: inception, generation: 0 })
    changeProjection(group, { genFloor: 3 })
    expect(await recordedController(group)).toEqual({ head: inception, generation: 3 })
    const reset = await createReset({ seed: epoch.seed, profile: 0, gen: 1 })
    changeProjection(group, { recordedLog: asControllerLog([epoch.inception, reset]), genFloor: 0 })
    expect(await recordedController(group)).toEqual({
      head: { sequence: reset.event.s, digest: digestOf(reset.event) },
      generation: 1,
    })
  })
})

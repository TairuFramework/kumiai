import { ed25519 } from '@noble/curves/ed25519.js'
import { fromB64U, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, test } from 'vitest'

import {
  buildCurrentGroupAnchorExtension,
  buildGroupAnchorExtension,
  controlCapabilities,
  decodeGroupAnchor,
  encodeGroupAnchor,
  GROUP_ANCHOR_EXTENSION_TYPE,
  type GroupAnchor,
  LEDGER_HEAD_EXTENSION_TYPE,
  RESERVED_EXTENSION_TYPE,
  readGroupAnchor,
  readGroupAnchorExtension,
} from '../src/anchor.js'
import { parseMLSCredentialIdentity } from '../src/credential.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { type HubAnchorKeys, readHubAnchorKeys } from '../src/index.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity, identityForGroup, randomIdentity } from './fixtures/device.js'

describe('group anchor', () => {
  test('an anchor with a structured app survives createGroup → readGroupAnchor', async () => {
    const alice = await randomIdentity()
    const app = {
      recoverySecret: 'c2VjcmV0',
      peers: ['did:example:a', 'did:example:b'],
      note: 'café ☕ — naïve',
      nested: { count: 3, flag: false },
    }
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1, app }

    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'anchored',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const read = readGroupAnchor(group)
    expect(read).not.toBeNull()
    expect(read?.creatorDID).toBe(alice.id)
    expect(read?.version).toBe(1)
    expect(read?.app).toEqual(app)
  })

  test('an anchor with no app round-trips and reads back with app undefined', async () => {
    const alice = await randomIdentity()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 2 }

    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'no-app',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const read = readGroupAnchor(group)
    expect(read?.creatorDID).toBe(alice.id)
    expect(read?.version).toBe(2)
    expect(read?.app).toBeUndefined()
  })

  test('a future-version anchor carrying an app joins but reads back with app withheld', async () => {
    const alice = await randomIdentity()
    const app = { recoverySecret: 'v2-seed', shape: 'unknown-to-v1' }
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 2, app }

    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'future-anchor',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const read = readGroupAnchor(group)
    expect(read?.creatorDID).toBe(alice.id)
    expect(read?.version).toBe(2)
    expect(read?.app).toBeUndefined()
  })

  test('createGroup without extensions auto-anchors with the default creator anchor', async () => {
    const alice = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID: 'plain' }),
    )
    const read = readGroupAnchor(group)
    expect(read?.creatorDID).toBe(alice.id)
    expect(read?.version).toBe(1)
    expect(read?.app).toBeUndefined()
    expect(readGroupAnchorExtension(group)).not.toBeNull()
  })

  test('createGroup fails closed when the anchor extension is present but undecodable', async () => {
    const alice = await randomIdentity()
    const corrupt = {
      type: GROUP_ANCHOR_EXTENSION_TYPE,
      data: new Uint8Array([0xff, 0xff, 0xff]),
    }
    await expect(
      createGroup(
        fixtureOptions({
          now: Date.now,
          identity: alice,
          groupID: 'corrupt',
          extensions: [corrupt],
          capabilities: controlCapabilities(),
        }),
      ),
    ).rejects.toThrow(/group anchor extension present but could not be decoded/)
  })

  test('createGroup rejects a caller-supplied anchor whose creatorDID is not the creating identity', async () => {
    const alice = await randomIdentity()
    const mallory = await randomIdentity()
    const anchor: GroupAnchor = { creatorDID: mallory.id, version: 1 }

    await expect(
      createGroup(
        fixtureOptions({
          now: Date.now,
          identity: alice,
          groupID: 'wrong-creator',
          extensions: [buildGroupAnchorExtension(anchor)],
          capabilities: controlCapabilities(),
        }),
      ),
    ).rejects.toThrow(
      new RegExp(
        `createGroup: the anchor's creatorDID \\(${mallory.id}\\) must be the creating identity \\(${alice.id}\\)`,
      ),
    )
  })

  test('decodeGroupAnchor returns null (never throws) on malformed bytes or wrong shape', () => {
    const enc = (s: string) => new TextEncoder().encode(s)
    expect(decodeGroupAnchor(enc('not json {'))).toBeNull()
    expect(decodeGroupAnchor(new Uint8Array([0xff, 0xfe, 0x00]))).toBeNull()
    expect(decodeGroupAnchor(enc('42'))).toBeNull()
    expect(decodeGroupAnchor(enc('"a string"'))).toBeNull()
    expect(decodeGroupAnchor(enc('null'))).toBeNull()
    expect(decodeGroupAnchor(enc(JSON.stringify({ version: 1 })))).toBeNull()
    expect(decodeGroupAnchor(enc(JSON.stringify({ creatorDID: 'did:x', version: '1' })))).toBeNull()
  })

  test('decodeGroupAnchor withholds app when version is above CURRENT_VERSION', () => {
    const future = encodeGroupAnchor({
      creatorDID: 'did:example:alice',
      version: 2,
      app: { recoverySecret: 'v2-seed', shape: 'unknown-to-v1' },
    })
    const decoded = decodeGroupAnchor(future)
    expect(decoded).not.toBeNull()
    expect(decoded?.creatorDID).toBe('did:example:alice')
    expect(decoded?.version).toBe(2)
    expect(decoded?.app).toBeUndefined()
    expect('app' in (decoded as object)).toBe(false)
  })

  test('decodeGroupAnchor keeps app for a version below CURRENT_VERSION', () => {
    const older = encodeGroupAnchor({
      creatorDID: 'did:example:alice',
      version: 0,
      app: { note: 'still readable' },
    })
    const decoded = decodeGroupAnchor(older)
    expect(decoded?.version).toBe(0)
    expect(decoded?.app).toEqual({ note: 'still readable' })
  })

  test('decodeGroupAnchor keeps app at the current version', () => {
    const current = encodeGroupAnchor({
      creatorDID: 'did:example:alice',
      version: 1,
      app: { recoverySecret: 'v1-seed' },
    })
    const decoded = decodeGroupAnchor(current)
    expect(decoded?.version).toBe(1)
    expect(decoded?.app).toEqual({ recoverySecret: 'v1-seed' })
  })

  test('controlCapabilities advertises all three extension types, exactly once each', () => {
    expect(GROUP_ANCHOR_EXTENSION_TYPE).toBe(0xf100)
    expect(LEDGER_HEAD_EXTENSION_TYPE).toBe(0xf101)
    expect(RESERVED_EXTENSION_TYPE).toBe(0xf102)

    const caps = controlCapabilities()
    expect(caps.extensions).toContain(GROUP_ANCHOR_EXTENSION_TYPE)
    expect(caps.extensions).toContain(LEDGER_HEAD_EXTENSION_TYPE)
    expect(caps.extensions).toContain(RESERVED_EXTENSION_TYPE)

    const occurrences = (type: number) => caps.extensions.filter((e) => e === type).length
    expect(occurrences(GROUP_ANCHOR_EXTENSION_TYPE)).toBe(1)
    expect(occurrences(LEDGER_HEAD_EXTENSION_TYPE)).toBe(1)
    expect(occurrences(RESERVED_EXTENSION_TYPE)).toBe(1)
  })

  test('an anchored group invites and admits a member who reads the same anchor', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const app = { recoverySecret: 'seed', epoch0Admin: 'alice' }
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1, app }

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'anchored-shared',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const bobBundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: bob,
        capabilities: controlCapabilities(),
      }),
    )

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })

    const { welcomeMessage, commitMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    expect(commitMessage).toBeInstanceOf(Uint8Array)

    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
    })

    const bobAnchor = readGroupAnchor(bobGroup)
    expect(bobAnchor?.creatorDID).toBe(alice.id)
    expect(bobAnchor?.version).toBe(1)
    expect(bobAnchor?.app).toEqual(app)
  })

  test('a GCE builder copies the anchor extension verbatim, never a re-encode', async () => {
    const alice = await randomIdentity()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1, app: { recoverySecret: 's' } }
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'verbatim',
        extensions: [buildGroupAnchorExtension(anchor)],
        capabilities: controlCapabilities(),
      }),
    )

    const extension = readGroupAnchorExtension(group)
    expect(extension).not.toBeNull()
    expect(extension?.type).toBe(GROUP_ANCHOR_EXTENSION_TYPE)
    const verbatim = extension?.data
    if (!(verbatim instanceof Uint8Array)) throw new Error('expected raw extension bytes')

    const decoded = readGroupAnchor(group)
    if (decoded == null) throw new Error('expected a decodable anchor')
    const reEncoded = encodeGroupAnchor(decoded)

    expect(verbatim).toEqual(readGroupAnchorExtension(group)?.data)
    expect(reEncoded).toBeInstanceOf(Uint8Array)
  })
})

test('strictLifecycleAnchorNumbers', () => {
  const base = { creatorDID: 'did:key:zCreator', version: 1, controller: 'did:kokuin:profile' }
  for (const [field, maximum] of [
    ['leafLifetime', 604_800],
    ['trustedGrantLifetime', 31_536_000],
  ] as const) {
    for (const value of [
      0,
      -1,
      maximum + 1,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
      1.5,
      '3600',
      null,
    ]) {
      expect(
        decodeGroupAnchor(new TextEncoder().encode(JSON.stringify({ ...base, [field]: value }))),
      ).toBeNull()
    }
    for (const value of [1, maximum]) {
      expect(
        decodeGroupAnchor(new TextEncoder().encode(JSON.stringify({ ...base, [field]: value }))),
      ).toMatchObject({ [field]: value })
    }
  }
  for (const controller of [null, 42, '', 'did:key:zForeign']) {
    expect(
      decodeGroupAnchor(new TextEncoder().encode(JSON.stringify({ ...base, controller }))),
    ).toBeNull()
  }
})

async function suppliedAnchorFixture() {
  const leaf = await buildBoundLeaf()
  const identity = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(41) })
  const controller = parseMLSCredentialIdentity(leaf.identity).controller
  if (controller == null) throw new Error('fixture has no controller binding')
  return { identity, controller }
}

test('a binding enriches an app-bearing supplied anchor with explicit lifecycle defaults', async () => {
  const { identity, controller } = await suppliedAnchorFixture()
  const app = { recoverySecret: 'c2VjcmV0', nested: { label: 'agents' } }
  const supplied = buildGroupAnchorExtension({ creatorDID: identity.id, version: 1, app })
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'supplied-lifecycle',
      controller,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
      extensions: [supplied],
    }),
  )
  expect(readGroupAnchor(group)).toEqual({
    creatorDID: identity.id,
    version: 1,
    app,
    controller: controller.id,
    leafLifetime: 86_400,
    trustedGrantLifetime: 2_592_000,
  })
  expect(decodeGroupAnchor(supplied.data as Uint8Array)?.controller).toBeUndefined()
})

test('enrichment preserves a supplied version and app while materialising missing lifetimes', async () => {
  const { identity, controller } = await suppliedAnchorFixture()
  const app = { recoverySecret: 'future-seed' }
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'supplied-partial-lifecycle',
      controller,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
      leafLifetime: 7200,
      trustedGrantLifetime: 86_400,
      extensions: [
        buildGroupAnchorExtension({
          creatorDID: identity.id,
          version: 2,
          app,
          controller: controller.id,
        }),
      ],
    }),
  )
  const bytes = readGroupAnchorExtension(group)?.data
  if (!(bytes instanceof Uint8Array)) throw new Error('expected anchor bytes')
  expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
    creatorDID: identity.id,
    version: 2,
    app,
    controller: controller.id,
    leafLifetime: 7200,
    trustedGrantLifetime: 86_400,
  })
})

test.each([
  { controller: 'did:kokuin:foreign' },
  { leafLifetime: 7200 },
  { trustedGrantLifetime: 86_400 },
])('supplied lifecycle fields must agree with creation defaults: %j', async (fields) => {
  const { identity, controller } = await suppliedAnchorFixture()
  await expect(
    createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'supplied-default-conflict',
        controller,
        controllerLog: { chain: fixtureChain(controller.head), events: [] },
        extensions: [buildGroupAnchorExtension({ creatorDID: identity.id, version: 1, ...fields })],
      }),
    ),
  ).rejects.toThrow()
})

test.each([{ leafLifetime: 86_400 }, { trustedGrantLifetime: 2_592_000 }])(
  'supplied lifecycle fields must agree with explicit options: %j',
  async (fields) => {
    const { identity, controller } = await suppliedAnchorFixture()
    await expect(
      createGroup(
        fixtureOptions({
          now: Date.now,
          identity,
          groupID: 'supplied-option-conflict',
          controller,
          controllerLog: { chain: fixtureChain(controller.head), events: [] },
          leafLifetime: 7200,
          trustedGrantLifetime: 86_400,
          extensions: [
            buildGroupAnchorExtension({
              creatorDID: identity.id,
              version: 1,
              controller: controller.id,
              ...fields,
            }),
          ],
        }),
      ),
    ).rejects.toThrow()
  },
)

test('a supplied controller refuses creation without a binding', async () => {
  const { identity, controller } = await suppliedAnchorFixture()
  await expect(
    createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'supplied-floating-creator',
        extensions: [
          buildGroupAnchorExtension({
            creatorDID: identity.id,
            version: 1,
            controller: controller.id,
          }),
        ],
      }),
    ),
  ).rejects.toThrow('floating-refused')
})

test('a supplied standard anchor keeps its exact bytes without a binding', async () => {
  const identity = await randomIdentity()
  const bytes = new TextEncoder().encode(
    JSON.stringify(
      { app: { recoverySecret: 'seed' }, version: 1, creatorDID: identity.id },
      null,
      2,
    ),
  )
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'supplied-standard-bytes',
      extensions: [{ type: GROUP_ANCHOR_EXTENSION_TYPE, data: bytes }],
    }),
  )
  expect(readGroupAnchorExtension(group)?.data).toEqual(bytes)
})

test('decodeGroupAnchor accepts directGrantsOnly only as true and only with a controller', () => {
  const base = { creatorDID: 'did:key:zCreator', version: 1 }
  const controlled = { ...base, controller: 'did:kokuin:profile' }
  const decode = (value: unknown) =>
    decodeGroupAnchor(new TextEncoder().encode(JSON.stringify(value)))
  for (const directGrantsOnly of [false, 1, 'true', null])
    expect(decode({ ...controlled, directGrantsOnly })).toBeNull()
  expect(decode({ ...base, directGrantsOnly: true })).toBeNull()
  const anchor: GroupAnchor = { ...controlled, directGrantsOnly: true }
  expect(decodeGroupAnchor(encodeGroupAnchor(anchor))).toEqual(anchor)
  expect(decode(controlled)).not.toHaveProperty('directGrantsOnly')
})

type ControlledGroupParams = {
  groupID: string
  directGrantsOnly?: true
  supplied?: Partial<GroupAnchor>
}

async function createControlledGroup({
  groupID,
  directGrantsOnly,
  supplied,
}: ControlledGroupParams) {
  const { identity, controller } = await suppliedAnchorFixture()
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID,
      controller,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
      ...(directGrantsOnly == null ? {} : { directGrantsOnly }),
      ...(supplied == null
        ? {}
        : {
            extensions: [
              buildGroupAnchorExtension({
                creatorDID: identity.id,
                version: 1,
                controller: controller.id,
                ...supplied,
              }),
            ],
          }),
    }),
  )
  return { group, identity, controller }
}

test('createGroup fixes directGrantsOnly in its anchor', async () => {
  const own = await createControlledGroup({ groupID: 'direct-own', directGrantsOnly: true })
  expect(readGroupAnchor(own.group)?.directGrantsOnly).toBe(true)
  for (const option of [{}, { directGrantsOnly: true as const }]) {
    const supplied = await createControlledGroup({
      groupID: 'direct-supplied',
      supplied: { directGrantsOnly: true, app: { name: 'team' } },
      ...option,
    })
    expect(readGroupAnchor(supplied.group)).toMatchObject({
      directGrantsOnly: true,
      app: { name: 'team' },
    })
  }
  for (const supplied of [undefined, {}]) {
    const without = await createControlledGroup({ groupID: 'direct-absent', supplied })
    expect(readGroupAnchor(without.group)).not.toHaveProperty('directGrantsOnly')
  }
})

test.each([false, true])(
  'createGroup refuses directGrantsOnly without a controller, supplied anchor: %j',
  async (isSupplied) => {
    const identity = await randomIdentity()
    await expect(
      createGroup(
        fixtureOptions({
          now: Date.now,
          identity,
          groupID: 'direct-uncontrolled',
          directGrantsOnly: true,
          ...(isSupplied
            ? { extensions: [buildGroupAnchorExtension({ creatorDID: identity.id, version: 1 })] }
            : {}),
        }),
      ),
    ).rejects.toThrow('directGrantsOnly requires a controller')
  },
)

test('createGroup refuses an option that the supplied anchor does not state', async () => {
  await expect(
    createControlledGroup({ groupID: 'direct-conflict', directGrantsOnly: true, supplied: {} }),
  ).rejects.toThrow('the supplied anchor does not state directGrantsOnly')
})

test('a Welcome joiner and a restored handle read the same value', async () => {
  const { group, identity, controller } = await createControlledGroup({
    groupID: 'direct-shared',
    directGrantsOnly: true,
  })
  const writeSeed = new Uint8Array(32).fill(42)
  const leaf = await buildBoundLeaf({ deviceSeed: writeSeed })
  const recipient = await createFixtureIdentity({ writeSeed })
  const binding = parseMLSCredentialIdentity(leaf.identity).controller
  if (binding == null) throw new Error('fixture has no controller binding')
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: recipient,
      controller: binding,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
    }),
  )
  const { invite } = await createInvite({ group, identity, recipientDID: recipient.id })
  const { welcomeMessage, newGroup } = await commitInvite({
    identity,
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: recipient,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle: bundle,
  })
  const restored = await restoreGroupState({
    serialized: serializeGroupState(newGroup),
    resolveControllerChain: fixtureResolveControllerChain,
  })
  expect(joined.anchor.directGrantsOnly).toBe(true)
  expect(restored.anchor).toEqual(joined.anchor)
})

const GENESIS = ed25519.getPublicKey(new Uint8Array(32).fill(1))
const CONTROLLER = ed25519.getPublicKey(new Uint8Array(32).fill(5))
const NON_CANONICAL_B64U = toB64U(Uint8Array.from([0xed, ...new Array(30).fill(0xff), 0x7f]))
const SMALL_ORDER = Uint8Array.from([1, ...new Array(31).fill(0)])

test.each([CONTROLLER, null])(
  'createGroup writes the hub keys into the anchor and a Welcome joiner reads them: %j',
  async (initialControllerKey) => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const hub: HubAnchorKeys = { genesisKey: GENESIS, initialControllerKey }
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'hub-welcome',
        hub,
      }),
    )
    const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { welcomeMessage } = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const { group: joined } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bundle,
    })
    expect(readHubAnchorKeys(group.anchor)).toEqual(hub)
    expect(readHubAnchorKeys(joined.anchor)).toEqual(hub)
    const bytes = readGroupAnchorExtension(group)?.data
    if (!(bytes instanceof Uint8Array)) throw new Error('expected anchor bytes')
    const json = JSON.parse(new TextDecoder().decode(bytes))
    expect(json.hubGenesis).toBe(toB64U(GENESIS))
    if (initialControllerKey === null) expect(json).not.toHaveProperty('hubInitialController')
    else expect(json.hubInitialController).toBe(toB64U(CONTROLLER))
  },
)

test('creation without hub keys adds only a salt to the default anchor', async () => {
  const identity = await randomIdentity()
  const { group } = await createGroup(
    fixtureOptions({ now: Date.now, identity, groupID: 'no-hub' }),
  )
  expect(readHubAnchorKeys(group.anchor)).toBeNull()
  expect(readGroupAnchorExtension(group)?.data).toEqual(
    new TextEncoder().encode(
      JSON.stringify({ creatorDID: identity.id, version: 1, salt: group.anchor.salt }),
    ),
  )
})

for (const field of ['genesisKey', 'initialControllerKey'] as const) {
  test.each([new Uint8Array(31), fromB64U(NON_CANONICAL_B64U), SMALL_ORDER])(
    `createGroup refuses malformed hub keys in ${field}: %j`,
    async (key) => {
      await expect(
        createGroup(
          fixtureOptions({
            now: Date.now,
            identity: await randomIdentity(),
            groupID: 'invalid-hub',
            hub: { genesisKey: GENESIS, initialControllerKey: CONTROLLER, [field]: key },
          }),
        ),
      ).rejects.toThrow(new TypeError('createGroup: invalid hub key'))
    },
  )
}

for (const version of [1, 2]) {
  test.each([
    { hubGenesis: toB64U(GENESIS).slice(1) },
    { hubGenesis: `${toB64U(GENESIS)}=` },
    { hubGenesis: 7 },
    { hubGenesis: NON_CANONICAL_B64U },
    { hubGenesis: toB64U(SMALL_ORDER) },
    { hubInitialController: toB64U(CONTROLLER) },
    ...[
      toB64U(CONTROLLER).slice(1),
      `${toB64U(CONTROLLER)}=`,
      7,
      NON_CANONICAL_B64U,
      toB64U(SMALL_ORDER),
    ].map((hubInitialController) => ({ hubGenesis: toB64U(GENESIS), hubInitialController })),
    { hubGenesis: `${toB64U(GENESIS).slice(0, -1)}x` },
  ])(`decodeGroupAnchor refuses malformed hub keys on version ${version}: %j`, (fields) => {
    expect(
      decodeGroupAnchor(
        new TextEncoder().encode(
          JSON.stringify({
            creatorDID: 'did:key:z',
            version,
            ...fields,
          }),
        ),
      ),
    ).toBeNull()
  })
  test(`decodeGroupAnchor preserves hub fields in recovery order on version ${version}`, () => {
    const anchor = {
      creatorDID: 'did:key:z',
      version,
      controller: 'did:kokuin:profile',
      leafLifetime: 86_400,
      trustedGrantLifetime: 2_592_000,
      hubGenesis: toB64U(GENESIS),
      hubInitialController: toB64U(CONTROLLER),
      ...(version === 1 ? { app: { label: 'hub' } } : {}),
    }
    const bytes = new TextEncoder().encode(JSON.stringify(anchor))
    const decoded = decodeGroupAnchor(bytes)
    if (decoded == null) throw new Error('expected decoded anchor')
    expect(encodeGroupAnchor(decoded)).toEqual(bytes)
  })
}

test('the hub genesis key is part of the recovery secret', async () => {
  const identity = await randomIdentity()
  const secrets: Array<string> = []
  for (const genesisKey of [
    GENESIS,
    ed25519.getPublicKey(new Uint8Array(32).fill(2)),
    null,
    GENESIS,
  ]) {
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'hub-recovery',
        ...(genesisKey === null ? {} : { hub: { genesisKey, initialControllerKey: null } }),
      }),
    )
    secrets.push(toB64U(await group.deriveRecoverySecret()))
  }
  expect(new Set(secrets.slice(0, 3)).size).toBe(3)
  expect(secrets[0]).toBe(secrets[3])
})

test.each([
  {},
  { hubGenesis: toB64U(CONTROLLER) },
  { hubGenesis: toB64U(GENESIS), hubInitialController: toB64U(CONTROLLER) },
])('a supplied anchor must carry exactly the hub keys it is created with: %j', async (fields) => {
  const identity = await randomIdentity()
  await expect(
    createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'hub-mismatch',
        hub: { genesisKey: GENESIS, initialControllerKey: null },
        extensions: [buildGroupAnchorExtension({ creatorDID: identity.id, version: 1, ...fields })],
      }),
    ),
  ).rejects.toThrow('createGroup: the hub keys must match the supplied anchor')
})

test('a supplied anchor with matching hub keys keeps its bytes', async () => {
  const identity = await randomIdentity()
  const supplied = buildGroupAnchorExtension({
    creatorDID: identity.id,
    version: 1,
    hubGenesis: toB64U(GENESIS),
  })
  const hub: HubAnchorKeys = { genesisKey: GENESIS, initialControllerKey: null }
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'hub-match',
      hub,
      extensions: [supplied],
    }),
  )
  expect(readHubAnchorKeys(group.anchor)).toEqual(hub)
  expect(readGroupAnchorExtension(group)?.data).toEqual(supplied.data)
})

test('a binding enriches a supplied anchor without dropping its hub keys', async () => {
  const { identity, controller } = await suppliedAnchorFixture()
  const hub: HubAnchorKeys = { genesisKey: GENESIS, initialControllerKey: CONTROLLER }
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'hub-enriched',
      controller,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
      hub,
      extensions: [
        buildGroupAnchorExtension({
          creatorDID: identity.id,
          version: 1,
          hubGenesis: toB64U(GENESIS),
          hubInitialController: toB64U(CONTROLLER),
          app: { label: 'preserved' },
        }),
      ],
    }),
  )
  expect(readHubAnchorKeys(group.anchor)).toEqual(hub)
  expect(group.anchor.app).toEqual({ label: 'preserved' })
  expect(group.anchor.controller).toBe(controller.id)
})

test.each([CONTROLLER, null, undefined])(
  'a binding builds an anchor with optional hub keys: %j',
  async (initialControllerKey) => {
    const { identity, controller } = await suppliedAnchorFixture()
    const hub =
      initialControllerKey === undefined ? undefined : { genesisKey: GENESIS, initialControllerKey }
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'hub-controlled',
        controller,
        controllerLog: { chain: fixtureChain(controller.head), events: [] },
        hub,
      }),
    )
    expect(readHubAnchorKeys(group.anchor)).toEqual(hub ?? null)
    if (hub === undefined) {
      expect(readGroupAnchorExtension(group)?.data).toEqual(
        new TextEncoder().encode(
          JSON.stringify({
            creatorDID: identity.id,
            version: 1,
            controller: controller.id,
            leafLifetime: 86_400,
            trustedGrantLifetime: 2_592_000,
            salt: group.anchor.salt,
          }),
        ),
      )
    } else expect(group.anchor).not.toHaveProperty('salt')
  },
)

const MIXED_ORDER = ed25519.Point.BASE.add(
  ed25519.Point.fromBytes(new Uint8Array(32), false),
).toBytes()

test.each(['hubGenesis', 'hubInitialController'])('anchor refuses mixed-order %s', (field) => {
  expect(
    decodeGroupAnchor(
      encodeGroupAnchor({
        creatorDID: 'did:example:creator',
        version: 1,
        hubGenesis: toB64U(GENESIS),
        [field]: toB64U(MIXED_ORDER),
      }),
    ),
  ).toBeNull()
})

const SALT = toB64U(new Uint8Array(32).fill(7))

function anchorBytes(fields: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ creatorDID: 'did:key:z', version: 1, ...fields }),
  )
}

test('two groups with the same creator and ID derive different recovery secrets', async () => {
  const identity = await randomIdentity()
  const params = fixtureOptions({ now: Date.now, identity, groupID: 'salted' })
  const { group: first } = await createGroup(params)
  const { group: second } = await createGroup(params)
  for (const group of [first, second]) {
    expect(fromB64U(group.anchor.salt ?? '')).toHaveLength(32)
  }
  expect(first.anchor.salt).not.toBe(second.anchor.salt)
  expect(await first.deriveRecoverySecret()).not.toEqual(await second.deriveRecoverySecret())
})

test('two controlled groups with the same creator and ID derive different recovery secrets', async () => {
  const { identity, controller } = await suppliedAnchorFixture()
  const params = fixtureOptions({
    now: Date.now,
    identity,
    groupID: 'salted-controlled',
    controller,
    controllerLog: { chain: fixtureChain(controller.head), events: [] },
  })
  const { group: first } = await createGroup(params)
  const { group: second } = await createGroup(params)
  for (const group of [first, second]) {
    expect(fromB64U(group.anchor.salt ?? '')).toHaveLength(32)
  }
  expect(first.anchor.salt).not.toBe(second.anchor.salt)
  expect(await first.deriveRecoverySecret()).not.toEqual(await second.deriveRecoverySecret())
})

test('a Welcome joiner and a restored handle derive the recovery secret of the creator', async () => {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const { group } = await createGroup(
    fixtureOptions({ now: Date.now, identity: alice, groupID: 'salted-members' }),
  )
  const secret = await group.deriveRecoverySecret()
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const { welcomeMessage } = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle: bundle,
  })
  const restored = await restoreGroupState({
    serialized: serializeGroupState(group),
    resolveControllerChain: fixtureResolveControllerChain,
  })
  expect(group.anchor.salt).toBeDefined()
  expect(joined.anchor.salt).toBe(group.anchor.salt)
  expect(restored.anchor.salt).toBe(group.anchor.salt)
  expect(await joined.deriveRecoverySecret()).toEqual(secret)
  expect(await restored.deriveRecoverySecret()).toEqual(secret)
})

test('a group created with hub keys has no salt', async () => {
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'hub-unsalted',
      hub: { genesisKey: GENESIS, initialControllerKey: CONTROLLER },
    }),
  )
  expect(group.anchor).not.toHaveProperty('salt')
})

test.each([
  7,
  null,
  '',
  toB64U(new Uint8Array(31)),
  toB64U(new Uint8Array(33)),
  `${SALT}=`,
  `${SALT.slice(0, -1)}d`,
])('decodeGroupAnchor refuses a malformed salt: %j', (salt) => {
  expect(decodeGroupAnchor(anchorBytes({ salt }))).toBeNull()
})

test('decodeGroupAnchor keeps a valid salt and its position', () => {
  for (let value = 0; value < 256; value++) {
    const salt = toB64U(new Uint8Array(32).fill(value))
    const bytes = anchorBytes({ salt, app: { label: 'salted' } })
    const decoded = decodeGroupAnchor(bytes)
    if (decoded == null) throw new Error('expected decoded anchor')
    expect(decoded.salt).toBe(salt)
    expect(encodeGroupAnchor(decoded)).toEqual(bytes)
  }
})

test.each([SALT, undefined])('a supplied anchor keeps exactly its own salt: %j', async (salt) => {
  const { identity, controller } = await suppliedAnchorFixture()
  const extension = buildGroupAnchorExtension({ creatorDID: identity.id, version: 1, salt })
  const { group: plain } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'supplied-salt',
      extensions: [extension],
    }),
  )
  const { group: controlled } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'supplied-salt-controlled',
      controller,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
      extensions: [extension],
    }),
  )
  expect(plain.anchor.salt).toBe(salt)
  expect(readGroupAnchorExtension(plain)?.data).toEqual(extension.data)
  expect(controlled.anchor.salt).toBe(salt)
  expect(controlled.anchor.controller).toBe(controller.id)
})

test('the supplied runtime provides the salt bytes', async () => {
  const { identity, controller } = await suppliedAnchorFixture()
  const runtime = createRuntime({
    getRandomValues: (array) => {
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength).fill(7)
      return array
    },
  })
  const extension = buildCurrentGroupAnchorExtension({ creatorDID: identity.id, runtime })
  expect(decodeGroupAnchor(extension.data as Uint8Array)?.salt).toBe(SALT)
  const params = { now: Date.now, identity, groupID: 'runtime-salt', runtime }
  const { group: plain } = await createGroup(fixtureOptions(params))
  const { group: controlled } = await createGroup(
    fixtureOptions({
      ...params,
      controller,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
    }),
  )
  expect(plain.anchor.salt).toBe(SALT)
  expect(controlled.anchor.salt).toBe(SALT)
})

describe('creatorManaged', () => {
  test.each([
    { creatorManaged: false },
    { creatorManaged: null },
    { creatorManaged: 1 },
    { creatorManaged: 'true' },
    { creatorManaged: true, controller: 'did:kokuin:profile' },
  ])('decodeGroupAnchor refuses %j', (fields) => {
    expect(decodeGroupAnchor(anchorBytes(fields))).toBeNull()
  })

  test.each<[string, HubAnchorKeys | undefined]>([
    ['without hub keys', undefined],
    ['with hub keys', { genesisKey: GENESIS, initialControllerKey: CONTROLLER }],
  ])('a built anchor keeps the setting and its bytes %s', (_name, hub) => {
    const { data } = buildCurrentGroupAnchorExtension({
      creatorDID: 'did:key:z',
      hub,
      app: { label: 'managed' },
      creatorManaged: true,
    })
    const decoded = decodeGroupAnchor(data as Uint8Array)
    if (decoded == null) throw new Error('expected decoded anchor')
    expect(decoded).toMatchObject({ creatorManaged: true, app: { label: 'managed' } })
    expect(encodeGroupAnchor(decoded)).toEqual(data)
  })

  test.each([undefined, false])('an anchor built with %j has no setting', (creatorManaged) => {
    const { data } = buildCurrentGroupAnchorExtension({ creatorDID: 'did:key:z', creatorManaged })
    const decoded = decodeGroupAnchor(data as Uint8Array)
    expect(decoded?.creatorDID).toBe('did:key:z')
    expect(decoded).not.toHaveProperty('creatorManaged')
  })

  test('createGroup takes the setting from a supplied anchor, with its hub keys', async () => {
    const identity = await randomIdentity()
    const hub = { genesisKey: GENESIS, initialControllerKey: CONTROLLER }
    const extension = buildCurrentGroupAnchorExtension({
      creatorDID: identity.id,
      hub,
      creatorManaged: true,
    })
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'creator-managed',
        hub,
        extensions: [extension],
      }),
    )
    expect(group.anchor.creatorManaged).toBe(true)
    expect(readGroupAnchorExtension(group)?.data).toEqual(extension.data)
  })

  test('createGroup refuses the setting for a group with a controller', async () => {
    const { identity, controller } = await suppliedAnchorFixture()
    await expect(
      createGroup(
        fixtureOptions({
          now: Date.now,
          identity,
          groupID: 'creator-managed-controlled',
          controller,
          controllerLog: { chain: fixtureChain(controller.head), events: [] },
          extensions: [
            buildCurrentGroupAnchorExtension({ creatorDID: identity.id, creatorManaged: true }),
          ],
        }),
      ),
    ).rejects.toThrow('could not be decoded')
  })
})

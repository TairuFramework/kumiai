import { audienceConfirmation, now } from '@kokuin/capability'
import {
  type AddEvent,
  ControllerFoldScope,
  type ControllerLog,
  createAdd,
  createControllerIdentity,
  createInception,
  createRemove,
  createRenew,
  createRevoke,
  createRotate,
  didFromInception,
  digestOf,
  epochHeads,
  foldLog,
  type InceptionEvent,
  type KeyState,
  type SignedEvent,
  snapshotOf,
} from '@kokuin/controller'
import {
  createMultiKeyIdentity,
  type DIDString,
  encodePublicKey,
  type MultiKeyIdentity,
  stringifyToken,
} from '@kokuin/token'
import { type ControllerBinding, mintLeafCapability, mintTrustedGrant } from '@kumiai/mls'

import { rememberToken } from './capability-tokens.js'
import { fixtureHead } from './controller-head.js'

const controllerSeed = new Uint8Array(32).fill(31)
const inception = await createInception({ seed: controllerSeed, profile: 0 })
const controllerID = didFromInception(inception.event)
export async function agent(seedByte: number): Promise<MultiKeyIdentity> {
  return await createMultiKeyIdentity({
    writeSeed: new Uint8Array(32).fill(seedByte),
    authoritySeed: new Uint8Array(32).fill((seedByte + 40) % 256),
    agreementSeed: new Uint8Array(32).fill((seedByte + 80) % 256),
  })
}
type BindingIssuer = { identity: MultiKeyIdentity; parent: string }
export type EpochMember = {
  identity: MultiKeyIdentity
  did: DIDString
  authorityPrivateKey: Uint8Array
  add: string
  event: SignedEvent<AddEvent>
}
export type Epoch = {
  seed: Uint8Array
  did: DIDString
  inception: SignedEvent<InceptionEvent>
  log: ControllerLog
  genesis: ControllerLog
  deltas: Array<ControllerLog>
  members: Array<EpochMember>
  head: KeyState
  root: { root: { seed: Uint8Array; profile: number } }
}
export async function buildEpoch({
  members = 3,
  renewEvery = 0,
  until = 0,
  revokes = 0,
}: {
  members?: number
  renewEvery?: number
  until?: number
  revokes?: number
} = {}): Promise<Epoch> {
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed: seed, profile: 0 })
  const did = didFromInception(inception.event)
  const log: ControllerLog = { chain: [inception], events: [] }
  const root = { root: { seed, profile: 0 } }
  const headOf = async () => {
    const folded = await foldLog({ did, input: log })
    if (!folded.ok) throw new Error(folded.reason)
    return folded.head
  }
  const pins = []
  for (let index = 0; index < members; index++) {
    const identity = await agent(53 + index)
    if (identity.authorityKey == null) throw new Error('Missing member authority key')
    const add = await createAdd({
      seed,
      profile: 0,
      did,
      head: await headOf(),
      parents: await epochHeads({ did: did, log: log }),
      member: {
        did: identity.longForm,
        key: encodePublicKey({ publicKey: identity.writeKey.publicKey, alg: 'EdDSA' }),
        lease: renewEvery || 1000,
      },
    })
    log.events.push(add)
    pins.push({
      identity,
      did: identity.longForm,
      authorityPrivateKey: identity.authorityKey.privateKey,
      add: digestOf(add.event),
      event: add,
    })
  }
  for (let index = 0; index < revokes; index++) {
    log.events.push(
      await createRevoke({
        did,
        head: await headOf(),
        parents: await epochHeads({ did: did, log: log }),
        signer: root,
        target: `did:key:denied-${index}`,
      }),
    )
  }
  const genesis = structuredClone(log)
  const deltas: Array<ControllerLog> = []
  if (renewEvery > 0) {
    for (let at = renewEvery; at <= until; at += renewEvery) {
      for (const [index, pin] of pins.entries()) {
        const author = pins[(index + 1) % pins.length]
        const renew = await createRenew({
          did,
          head: await headOf(),
          parents: await epochHeads({ did: did, log: log }),
          signer:
            pins.length < 2 || author == null
              ? root
              : { member: { authorityPrivateKey: author.authorityPrivateKey, add: author.add } },
          add: pin.add,
          lease: at + renewEvery,
        })
        log.events.push(renew)
        deltas.push({ chain: [], events: [renew] })
      }
    }
  }
  return { seed, did, inception, log, genesis, deltas, members: pins, head: await headOf(), root }
}

type GrantParams = {
  identity: MultiKeyIdentity
  pin?: EpochMember
  iat?: number
}

export async function managementFixture(kind: 'root' | 'mbr' | 'membership') {
  const now = Math.floor(Date.now() / 1000)
  const epoch = await buildEpoch({ members: 2, renewEvery: now + 10_000 })
  const [member, unknown] = epoch.members
  if (member == null || unknown == null) throw new Error('Missing members')
  let log: ControllerLog = { chain: epoch.log.chain, events: [member.event] }
  const newcomer = await agent(63)
  const newcomerLongForm = newcomer.longForm
  if (newcomerLongForm == null) throw new Error('Missing admission long form')
  const alice = await agent(41)
  const bob = kind === 'membership' ? member.identity : await agent(61)
  const binding = async (iat: number, pin = member): Promise<ControllerBinding> => {
    if (kind === 'membership')
      return { id: epoch.did, head: fixtureHead(log.chain), member: { add: pin.add, g: 0 }, iat }
    if (kind === 'root') return timedBinding({ identity: bob, iat, exp: now + 1000 })
    return grant({ identity: bob, pin, iat })
  }
  const grant = async ({ identity, pin = member, iat = now - 20 }: GrantParams) => ({
    id: epoch.did,
    head: fixtureHead(log.chain),
    capabilityDigest: rememberToken(
      stringifyToken(
        await pin.identity.signAuthorityToken({
          payload: {
            sub: epoch.did,
            aud: identity.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.writeKey.publicKey }),
            iat,
            exp: now + 1000,
            mbr: { add: pin.add, g: 0 },
          },
          embedLongForm: true,
        }),
      ),
    ),
  })
  return {
    alice,
    bob,
    log,
    creatorBinding: await timedBinding({ identity: alice, iat: now - 20, exp: now + 1000 }),
    binding,
    member: { did: member.identity.id, add: member.add },
    newcomer,
    deniedDID: newcomer.id,
    denialAliases: { long: newcomerLongForm, short: newcomer.id },
    nextLog: async (op: 'log' | 'deny' | 'deny-alias' | 'remove') => {
      const folded = await foldLog({ did: epoch.did, input: log })
      if (!folded.ok) throw new Error(folded.reason)
      const params = {
        did: epoch.did,
        head: folded.head,
        parents: await epochHeads({ did: epoch.did, log: log }),
        signer: epoch.root,
      }
      const event =
        op === 'log'
          ? unknown.event
          : op === 'deny'
            ? await createRevoke({ ...params, target: newcomer.id })
            : op === 'deny-alias'
              ? await createRevoke({ ...params, target: newcomerLongForm })
              : await createRemove({ ...params, add: member.add })
      log = { chain: log.chain, events: [...log.events, event] }
      return log
    },
    admissionBinding: (authority: 'effective' | 'removed' | 'unavailable' | 'foreign') =>
      authority === 'foreign'
        ? binding(now - 20)
        : grant({ identity: newcomer, pin: authority === 'unavailable' ? unknown : member }),
  }
}

export type TimedBindingParams = {
  identity: MultiKeyIdentity
  iat: number
  exp: number
  parent?: string
  issuer?: MultiKeyIdentity
  prefix?: Array<SignedEvent>
}

export async function timedBinding(params: TimedBindingParams): Promise<ControllerBinding> {
  const { identity, iat, exp } = params
  const prefix = params.prefix ?? [inception]
  const signer =
    params.issuer ??
    (await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: { chain: prefix, events: [] },
    }))
  return {
    id: controllerID,
    head: fixtureHead(prefix),
    ...(params.parent == null
      ? {}
      : {
          holderGrantDigest: (await timedBinding({ identity, iat, exp: iat + 1000, prefix }))
            .capabilityDigest,
        }),
    capabilityDigest: rememberToken(
      stringifyToken(
        await ('signAuthorityToken' in signer
          ? signer.signAuthorityToken.bind(signer)
          : signer.signToken.bind(signer))({
          payload: {
            sub: controllerID,
            aud: identity.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.writeKey.publicKey }),
            iat,
            exp,
            ...(params.parent == null ? {} : { capDigest: rememberToken(params.parent) }),
          },
        }),
      ),
    ),
  }
}

export type BindingForParams = {
  identity: MultiKeyIdentity
  prefix?: Array<SignedEvent>
  issuer?: BindingIssuer
}

export async function bindingFor({
  identity,
  prefix = [inception],
  issuer,
}: BindingForParams): Promise<ControllerBinding> {
  const signer =
    issuer?.identity ??
    (await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: { chain: prefix, events: [] },
    }))
  const holderGrant = issuer == null ? undefined : await trustedGrant(identity, prefix)
  const capability = await mintLeafCapability({
    now: Date.now,
    signer,
    controllerID,
    audience: identity.id,
    leafKey: identity.writeKey.publicKey,
    exp: now() + 3600,
    ...(issuer == null ? {} : { parent: issuer.parent }),
  })
  return {
    id: controllerID,
    head: fixtureHead(prefix),
    capabilityDigest: rememberToken(capability),
    ...(holderGrant == null ? {} : { holderGrantDigest: rememberToken(holderGrant) }),
  }
}

export async function trustedGrant(
  identity: MultiKeyIdentity,
  prefix: Array<SignedEvent> = [inception],
) {
  const token = await mintTrustedGrant({
    now: Date.now,
    signer: await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: { chain: prefix, events: [] },
    }),
    controllerID,
    audience: identity.id,
    leafKey: identity.writeKey.publicKey,
    exp: now() + 7200,
  })
  rememberToken(token)
  return token
}

export function createEpochRotator(epoch: Epoch) {
  const foldScope = new ControllerFoldScope()
  const snapshot = snapshotOf({ state: epoch.head })
  return async () => {
    const prior = epoch.log.chain.at(-1)
    if (prior == null) throw new Error('Missing controller epoch')
    const folded = await foldLog({ did: epoch.did, input: epoch.log, foldScope })
    if (!folded.ok) throw new Error(folded.reason)
    epoch.log.chain.push(
      await createRotate({
        seed: epoch.seed,
        profile: 0,
        did: epoch.did,
        prior: prior.event,
        state: folded.head,
        snapshot,
      }),
    )
  }
}

import { capabilityDigest } from '@kokuin/capability'
import {
  type ControllerLog,
  createAdd,
  createControllerIdentity,
  createInception,
  createRemove,
  createReset,
  createRevoke,
  createRotate,
  didFromInception,
  digestOf,
  epochHeads,
  foldLog,
  snapshotOf,
} from '@kokuin/controller'
import { encodePublicKey, type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import {
  type ControllerBinding,
  mintLeafCapability,
  mintTrustedGrant,
  type ResolveControllerChain,
} from '@kumiai/mls'

import { active, createHubs, createTeamMember, type TeamMember, teamURL, together } from './team.js'

export type BindingKind = 'controller' | 'management' | 'membership' | 'delegated'

export async function controllerFixture({ leaseSeconds = 86_400 }: { leaseSeconds?: number } = {}) {
  const { hub, next } = await createHubs()
  const seed = crypto.getRandomValues(new Uint8Array(32))
  const inception = await createInception({ seed, profile: 0 })
  const controllerID = didFromInception(inception.event)
  const log: ControllerLog = { chain: [inception], events: [] }
  const chains = { available: true }
  const resolveControllerChain: ResolveControllerChain = async ({
    controllerID: requested,
    head,
  }) => {
    const index = log.chain.findIndex(
      ({ event }) => event.s === head.sequence && digestOf(event) === head.digest,
    )
    return chains.available && normalizeDID(requested) === normalizeDID(controllerID) && index >= 0
      ? structuredClone(log.chain.slice(0, index + 1))
      : null
  }
  const addMember = () => createTeamMember({ hub, next, resolveControllerChain })
  const addManager = async (member: TeamMember) => {
    const folded = await foldLog({ did: controllerID, input: log })
    if (!folded.ok) throw new Error(folded.reason)
    const add = await createAdd({
      seed,
      profile: 0,
      did: controllerID,
      head: folded.head,
      parents: await epochHeads({ did: controllerID, log }),
      member: {
        did: member.identity.longForm,
        key: encodePublicKey({ publicKey: member.identity.writeKey.publicKey, alg: 'EdDSA' }),
        lease: Math.floor(Date.now() / 1000) + leaseSeconds,
      },
    })
    log.events.push(add)
    return { member, add: digestOf(add.event) }
  }
  const first = await addManager(await addMember())
  const second = await addManager(await addMember())
  const intermediary = await addMember()
  const signer = () => createControllerIdentity({ seed, profile: 0, log })
  const bindingFor = async ({
    member,
    kind,
    manager = first,
    expires,
    issuedAt = Date.now(),
  }: {
    member: TeamMember
    kind: BindingKind
    manager?: typeof first
    expires?: number
    issuedAt?: number
  }): Promise<{ binding: ControllerBinding; capabilityTokens: Array<string> }> => {
    const now = () => issuedAt
    const last = log.chain.at(-1)?.event
    if (last == null) throw new Error('Missing head')
    const base = { id: controllerID, head: { sequence: last.s, digest: digestOf(last) } }
    if (kind === 'membership') {
      const pin =
        member === first.member
          ? first
          : member === second.member
            ? second
            : await addManager(member)
      return {
        binding: { ...base, member: { add: pin.add, g: last.g }, iat: Math.floor(issuedAt / 1000) },
        capabilityTokens: [],
      }
    }
    const exp = expires ?? Math.floor(issuedAt / 1000) + 3600
    const parent =
      kind === 'delegated'
        ? await mintTrustedGrant({
            signer: await signer(),
            now,
            controllerID,
            audience: intermediary.identity.id,
            leafKey: intermediary.identity.writeKey.publicKey,
            exp,
          })
        : undefined
    const grantSigner: MultiKeyIdentity | Awaited<ReturnType<typeof signer>> =
      kind === 'controller'
        ? await signer()
        : kind === 'delegated'
          ? intermediary.identity
          : manager.member.identity
    const token = await mintLeafCapability({
      signer: grantSigner,
      now,
      controllerID,
      audience: member.identity.id,
      leafKey: member.identity.writeKey.publicKey,
      exp,
      ...(parent == null ? {} : { parent }),
      ...(kind === 'management' ? { member: { add: manager.add, g: last.g } } : {}),
    })
    const holder =
      parent == null
        ? undefined
        : await mintTrustedGrant({
            signer: await signer(),
            now,
            controllerID,
            audience: member.identity.id,
            leafKey: member.identity.writeKey.publicKey,
            exp,
          })
    return {
      binding: {
        ...base,
        capabilityDigest: capabilityDigest(token),
        ...(holder == null ? {} : { holderGrantDigest: capabilityDigest(holder) }),
      },
      capabilityTokens: parent == null || holder == null ? [token] : [token, parent, holder],
    }
  }
  const removeManager = async (manager = first) => {
    const folded = await foldLog({ did: controllerID, input: log })
    if (!folded.ok) throw new Error(folded.reason)
    const authorityPrivateKey = second.member.identity.authorityKey?.privateKey
    if (authorityPrivateKey == null) throw new Error('Missing authority key')
    const removal = await createRemove({
      did: controllerID,
      head: folded.head,
      parents: await epochHeads({ did: controllerID, log }),
      signer:
        manager === second
          ? { root: { seed, profile: 0 } }
          : { member: { authorityPrivateKey, add: second.add } },
      add: manager.add,
    })
    log.events.push(removal)
    return { log: structuredClone(log), remove: [{ did: manager.member.did, add: manager.add }] }
  }
  const denyMember = async (target: string) => {
    const folded = await foldLog({ did: controllerID, input: log })
    if (!folded.ok) throw new Error(folded.reason)
    log.events.push(
      await createRevoke({
        did: controllerID,
        head: folded.head,
        parents: await epochHeads({ did: controllerID, log }),
        signer: { root: { seed, profile: 0 } },
        target,
      }),
    )
    return structuredClone(log)
  }
  const settleLog = async (drop: Array<string> = []) => {
    const folded = await foldLog({ did: controllerID, input: log })
    const prior = log.chain.at(-1)
    if (!folded.ok || prior == null) throw new Error('Missing controller head')
    log.chain.push(
      await createRotate({
        seed,
        profile: 0,
        did: controllerID,
        prior: prior.event,
        state: folded.head,
        snapshot: snapshotOf({ state: folded.head, members: drop }),
      }),
    )
    log.events = []
    return structuredClone(log)
  }
  const resetLog = async (gen: number, retain = true) => {
    const folded = await foldLog({ did: controllerID, input: log })
    if (!folded.ok) throw new Error(folded.reason)
    log.chain.push(
      await createReset({
        seed,
        profile: 0,
        gen,
        ...(retain ? { snapshot: snapshotOf({ state: folded.head }) } : {}),
      }),
    )
    log.events = []
    return structuredClone(log)
  }
  const extendLog = async () => {
    const manager = await addManager(await addMember())
    return { manager, log: structuredClone(log) }
  }
  return {
    hub,
    next,
    controllerID,
    log,
    chains,
    first,
    second,
    addMember,
    addManager,
    bindingFor,
    extendLog,
    removeManager,
    denyMember,
    settleLog,
    resetLog,
  }
}

export async function createControllerTeam({
  kinds = ['controller', 'management', 'membership'],
  managers = false,
  directGrantsOnly,
  leaseSeconds,
}: {
  kinds?: Array<BindingKind>
  managers?: boolean
  directGrantsOnly?: boolean
  leaseSeconds?: number
} = {}) {
  const f = await controllerFixture({ leaseSeconds })
  const members = await Promise.all(
    kinds.map((_, index) =>
      managers && index < 2
        ? Promise.resolve(index === 0 ? f.first.member : f.second.member)
        : f.addMember(),
    ),
  )
  const bindings = []
  for (const [index, member] of members.entries()) {
    const kind = kinds[index]
    if (kind == null) throw new Error('Missing binding kind')
    bindings.push(await f.bindingFor({ member, kind }))
  }
  const first = members[0]
  const binding = bindings[0]
  if (first == null || binding == null) throw new Error('Missing creator')
  const devices = await Promise.all(members.map((member) => member.open()))
  const creatorDevice = devices[0]
  if (creatorDevice == null) throw new Error('Missing device')
  const creatorGroup = await creatorDevice.createGroup({
    hub: teamURL,
    anchored: false,
    controller: { ...binding, log: f.log, directGrantsOnly },
  })
  const groups = [creatorGroup]
  await active(creatorGroup)
  for (let index = 1; index < devices.length; index++) {
    const device = devices[index]
    const controller = bindings[index]
    if (device == null || controller == null) throw new Error('Missing device')
    const { request } = await device.prepareJoin({
      controller: { ...controller, controllerLog: f.log },
    })
    groups.push(await device.join(await creatorGroup.invite(request)))
  }
  await together(...groups)
  return { ...f, members, devices, groups, bindings, groupID: creatorGroup.id }
}

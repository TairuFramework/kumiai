import { capabilityDigest } from '@kokuin/capability'
import {
  type ControllerLog,
  createAdd,
  createControllerIdentity,
  createInception,
  createRemove,
  createReset,
  didFromInception,
  digestOf,
  epochHeads,
  foldLog,
  snapshotOf,
} from '@kokuin/controller'
import { encodePublicKey, normalizeDID } from '@kokuin/token'
import {
  createDevice,
  type DeviceGroup,
  type DeviceHooks,
  type DeviceStorage,
} from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { type ControllerBinding, mintLeafCapability, mintTrustedGrant } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, vi } from 'vitest'

import { wireFixture } from './delegated-recovery.js'
import { deviceIdentity, unpacedHubs } from './device.js'

export const controllerHubURL = 'https://hub.example/'
export const controllerProtocols = {
  app: { note: { type: 'event' as const, retain: 'log' as const } },
}
type ControllerTestStorage = Awaited<
  ReturnType<ReturnType<typeof createMemoryDeviceWorld>['open']>
> &
  DeviceStorage<MemoryScope>
export type ControllerTestGroup = DeviceGroup<typeof controllerProtocols>
export const controllerActive = (...groups: Array<ControllerTestGroup>) =>
  vi.waitFor(
    () => {
      for (const group of groups)
        expect(group.health()).toMatchObject({
          activation: 'active',
          running: true,
          blocked: null,
          recovery: 'idle',
        })
    },
    { timeout: 25_000 },
  )
export const controllerTogether = (...groups: Array<ControllerTestGroup>) =>
  vi.waitFor(
    async () => {
      const states = await Promise.all(groups.map((group) => group.snapshot()))
      for (const state of states) {
        expect(state.epoch).toBe(states[0]?.epoch)
        expect(state.bindings).toEqual(states[0]?.bindings)
        expect(state.ledger).toEqual(states[0]?.ledger)
      }
    },
    { timeout: 25_000 },
  )

export async function deviceControllerFixture(
  cleanup: Array<() => Promise<unknown>>,
  { initialMembers = 4 }: { initialMembers?: number } = {},
) {
  const wire = wireFixture(cleanup, {
    chains: false,
    authorize: () => true,
    clock: () => Math.floor(Date.now() / 1000),
  })
  const seed = crypto.getRandomValues(new Uint8Array(32))
  const inception = await createInception({ seed, profile: 0 })
  const controllerID = didFromInception(inception.event)
  const log: ControllerLog = { chain: [inception], events: [] }
  const head = { sequence: inception.event.s, digest: digestOf(inception.event) }
  const identities = await Promise.all(Array.from({ length: 4 }, () => deviceIdentity()))
  const intermediary = await deviceIdentity()
  const members: Array<string> = []
  const storage: Array<ControllerTestStorage> = await Promise.all(
    identities.map(async (identity, index) => {
      const folded = await foldLog({ did: controllerID, input: log })
      if (!folded.ok) throw new Error(folded.reason)
      const add = await createAdd({
        seed,
        profile: 0,
        did: controllerID,
        head: folded.head,
        parents: await epochHeads({ did: controllerID, log }),
        member: {
          did: identity.longForm,
          key: encodePublicKey({ publicKey: identity.writeKey.publicKey, alg: 'EdDSA' }),
          lease: Math.floor(Date.now() / 1000) + 86_400,
        },
      })
      if (index < initialMembers) {
        log.events.push(add)
        members[index] = digestOf(add.event)
      }
      const opened = await createMemoryDeviceWorld().open()
      const base: ControllerTestStorage = opened
      base.resolveControllerChain =
        () =>
        async ({ controllerID: requested, head: wanted }) => {
          const index = log.chain.findIndex(
            ({ event }) => event.s === wanted.sequence && digestOf(event) === wanted.digest,
          )
          return normalizeDID(requested) === normalizeDID(controllerID) && index >= 0
            ? structuredClone(log.chain.slice(0, index + 1))
            : null
        }
      return base
    }),
  )
  const notes = identities.map(() => 0)
  const lost = identities.map(
    () => [] as Array<Parameters<NonNullable<DeviceHooks<MemoryScope>['commitLost']>>[1]>,
  )
  const bindingFor = async (
    index: number,
    kind:
      | 'membership'
      | 'controller'
      | 'management'
      | 'delegated'
      | 'survivor'
      | 'short' = 'membership',
  ): Promise<{ binding: ControllerBinding; capabilityTokens: Array<string> }> => {
    const identity = identities[index]
    const member = members[index]
    if (identity == null) throw new Error('Missing member')
    const issuedAt = Date.now()
    const now = () => issuedAt
    const last = log.chain.at(-1)?.event
    if (last == null) throw new Error('Missing head')
    const base = { id: controllerID, head: { sequence: last.s, digest: digestOf(last) } }
    if (kind === 'membership') {
      if (member == null) throw new Error('Missing membership')
      return {
        binding: {
          ...base,
          member: { add: member, g: last.g },
          iat: Math.floor(issuedAt / 1000),
        } satisfies ControllerBinding,
        capabilityTokens: [],
      }
    }
    const signer = await createControllerIdentity({ seed, profile: 0, log })
    const manager = identities[kind === 'survivor' || index === 0 ? 1 : 0]
    const managerAdd = members[kind === 'survivor' || index === 0 ? 1 : 0]
    if (manager == null || managerAdd == null) throw new Error('Missing manager')
    const exp = Math.floor(issuedAt / 1000) + (kind === 'short' ? 60 : 3600)
    const parent =
      kind === 'delegated'
        ? await mintTrustedGrant({
            signer,
            now,
            controllerID,
            audience: intermediary.id,
            leafKey: intermediary.writeKey.publicKey,
            exp,
          })
        : undefined
    const token = await mintLeafCapability({
      signer: kind === 'controller' ? signer : kind === 'delegated' ? intermediary : manager,
      now,
      controllerID,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      exp,
      ...(parent == null ? {} : { parent }),
      ...(kind === 'management' || kind === 'survivor' || kind === 'short'
        ? { member: { add: managerAdd, g: last.g } }
        : {}),
    })
    const holder =
      parent == null
        ? undefined
        : await mintTrustedGrant({
            signer,
            now,
            controllerID,
            audience: identity.id,
            leafKey: identity.writeKey.publicKey,
            exp,
          })
    return {
      binding: {
        ...base,
        capabilityDigest: capabilityDigest(token),
        ...(holder == null ? {} : { holderGrantDigest: capabilityDigest(holder) }),
      } satisfies ControllerBinding,
      capabilityTokens: parent == null || holder == null ? [token] : [token, parent, holder],
    }
  }
  const open = async (
    index: number,
    options: { storage?: DeviceStorage<MemoryScope>; hooks?: DeviceHooks<MemoryScope> } = {},
  ) => {
    const identity = identities[index]
    const base = options.storage ?? storage[index]
    if (identity == null || base == null) throw new Error('Missing member')
    const device = await createDevice({
      identity,
      storage: base,
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: controllerProtocols,
      handlers: () => ({
        app: {
          note: async () => {
            notes[index] = (notes[index] ?? 0) + 1
          },
        },
      }),
      hubs: unpacedHubs(),
      createHubTransport: () => wire.openTransport(),
      hooks: {
        ...options.hooks,
        commitLost: async (tx, notice) => {
          await options.hooks?.commitLost?.(tx, notice)
          base.onCommit(tx, () => {
            lost[index]?.push(notice)
          })
        },
      },
    })
    cleanup.push(() => device.dispose().catch(() => {}))
    return device
  }
  const removeManager = async (index: number) => {
    const folded = await foldLog({ did: controllerID, input: log })
    const add = members[index]
    const identity = identities[index]
    if (!folded.ok || add == null || identity == null) throw new Error('Missing manager')
    log.events.push(
      await createRemove({
        did: controllerID,
        head: folded.head,
        parents: await epochHeads({ did: controllerID, log }),
        signer: { root: { seed, profile: 0 } },
        add,
      }),
    )
    return { log: structuredClone(log), remove: [{ did: identity.id, add }] }
  }
  const resetLog = async (gen: number) => {
    const folded = await foldLog({ did: controllerID, input: log })
    if (!folded.ok) throw new Error(folded.reason)
    log.chain.push(
      await createReset({ seed, profile: 0, gen, snapshot: snapshotOf({ state: folded.head }) }),
    )
    log.events = []
    return structuredClone(log)
  }
  return {
    removeManager,
    resetLog,
    members,
    wire,
    seed,
    identities,
    log,
    head,
    storage,
    notes,
    lost,
    bindingFor,
    open,
    controllerID,
  }
}

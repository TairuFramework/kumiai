import { capabilityDigest } from '@kokuin/capability'
import {
  type ControllerLog,
  createAdd,
  createControllerIdentity,
  createInception,
  didFromInception,
  digestOf,
  epochHeads,
  foldLog,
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

export async function deviceControllerFixture(cleanup: Array<() => Promise<unknown>>) {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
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
      log.events.push(add)
      members[index] = digestOf(add.event)
      const opened = await createMemoryDeviceWorld().open()
      const base: ControllerTestStorage = opened
      base.resolveControllerChain =
        () =>
        async ({ controllerID: requested, head: wanted }) =>
          normalizeDID(requested) === normalizeDID(controllerID) &&
          wanted.sequence === head.sequence &&
          wanted.digest === head.digest
            ? structuredClone(log.chain)
            : null
      return base
    }),
  )
  const notes = identities.map(() => 0)
  const lost = identities.map(
    () => [] as Array<Parameters<NonNullable<DeviceHooks<MemoryScope>['commitLost']>>[1]>,
  )
  const bindingFor = async (
    index: number,
    kind: 'membership' | 'controller' | 'management' | 'delegated' = 'membership',
  ): Promise<{ binding: ControllerBinding; capabilityTokens: Array<string> }> => {
    const identity = identities[index]
    const member = members[index]
    if (identity == null || member == null) throw new Error('Missing member')
    const issuedAt = Date.now()
    const now = () => issuedAt
    const base = { id: controllerID, head }
    if (kind === 'membership')
      return {
        binding: {
          ...base,
          member: { add: member, g: 0 },
          iat: Math.floor(issuedAt / 1000),
        } satisfies ControllerBinding,
        capabilityTokens: [],
      }
    const signer = await createControllerIdentity({ seed, profile: 0, log })
    const manager = identities[index === 0 ? 1 : 0]
    const managerAdd = members[index === 0 ? 1 : 0]
    if (manager == null || managerAdd == null) throw new Error('Missing manager')
    const exp = Math.floor(issuedAt / 1000) + 3600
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
      ...(kind === 'management' ? { member: { add: managerAdd, g: 0 } } : {}),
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
  return { wire, seed, identities, log, head, storage, notes, lost, bindingFor, open, controllerID }
}

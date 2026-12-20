import { readFile } from 'node:fs/promises'
import { deserialize } from 'node:v8'
import {
  type AddEvent,
  type ControllerLog,
  canonicalBytes,
  createAdd,
  createInception,
  createRenew,
  createRevoke,
  didFromInception,
  digestOf,
  epochHeads,
  type InceptionEvent,
  type KeyState,
  MAX_EPOCH_EVENTS,
  type SignedEvent,
} from '@kokuin/controller'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import {
  createMultiKeyIdentity,
  type DIDString,
  encodePublicKey,
  type MultiKeyIdentity,
} from '@kokuin/token'
import { toB64U } from '@sozai/codec'

import { foldControllerLog } from '../../src/controller-log.js'
import type { DeviceRegistry } from '../../src/registry.js'
import { remember } from './device.js'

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
    const folded = await foldControllerLog({ did, log })
    if (!folded.ok) throw new Error(folded.reason)
    return folded.head
  }
  const pins = []
  for (let index = 0; index < members; index++) {
    const privateKey = new Uint8Array(32).fill(53 + index)
    const identity = remember(
      await createMultiKeyIdentity({
        writeSeed: privateKey,
        authoritySeed: new Uint8Array(32).fill(93 + index),
        agreementSeed: new Uint8Array(32).fill(123 + index),
      }),
    )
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

type SaturatedFixture = { log: ControllerLog; registry: DeviceRegistry }

let saturated: Promise<SaturatedFixture> | undefined

function saturatedFixture(): Promise<SaturatedFixture> {
  const path = process.env.KUMIAI_MLS_SATURATED_FIXTURE_PATH
  if (path == null || path.length === 0) throw new Error('Missing saturated fixture path')
  saturated ??= readFile(path).then((raw) => deserialize(raw) as SaturatedFixture)
  return saturated
}

export async function saturatedLog(): Promise<ControllerLog> {
  return structuredClone((await saturatedFixture()).log)
}

export async function saturatedRegistry(): Promise<DeviceRegistry> {
  return structuredClone((await saturatedFixture()).registry)
}

export async function buildSaturatedLog(): Promise<ControllerLog> {
  const fixture = await buildEpoch({ members: 2 })
  const member = fixture.members[0]
  const author = fixture.members[1]
  if (member == null || author == null) throw new Error('Missing member')
  const renew = await createRenew({
    did: fixture.did,
    head: fixture.head,
    parents: [member.add, author.add],
    signer: { member: author },
    add: member.add,
    lease: 2000,
  })
  const crypto = createNapiCrypto()
  for (let index = 0; index < MAX_EPOCH_EVENTS - 1; index++) {
    const event = { ...renew.event, lease: 2000 + index }
    fixture.log.events.push({
      event,
      sigs: [
        toB64U(
          await crypto.sign({
            alg: 'ML-DSA-65-Ed25519',
            message: canonicalBytes(event),
            privateKey: author.authorityPrivateKey,
          }),
        ),
      ],
    })
  }
  return fixture.log
}

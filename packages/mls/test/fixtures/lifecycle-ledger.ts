import { now } from '@kokuin/capability'
import {
  type ControllerLog,
  createControllerIdentity,
  createInception,
  didFromInception,
  type SignedEvent,
} from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import { createCommit, defaultProposalTypes, encode, joinGroup, mlsMessageEncoder } from 'ts-mls'

import { mintLeafCapability, mintTrustedGrant } from '../../src/capability.js'
import { asControllerLog } from '../../src/controller-log.js'
import type { ControllerBinding } from '../../src/credential.js'
import { createDIDAuthenticationService } from '../../src/engine/authentication.js'
import { toEngineExtensions } from '../../src/engine/extensions.js'
import {
  type NativeState as EngineState,
  nativeContext,
  nativeState,
} from '../../src/engine/native-state.js'
import { encodeControlEnvelope } from '../../src/envelope.js'
import { commitWithEntries } from '../../src/group-commit.js'
import { resolveMLSContext } from '../../src/group-context.js'
import { createGroup } from '../../src/group-create.js'
import { createKeyPackageBundle } from '../../src/group-credential.js'
import { deriveGroup, type GroupHandle } from '../../src/group-handle.js'
import { buildLedgerHeadExtension, extendHead, readLedgerHead } from '../../src/head.js'
import { ledgerEntryDigest } from '../../src/ledger.js'
import {
  fixtureLookup,
  fixtureOptions,
  rememberRawToken,
  rememberToken,
} from './capability-tokens.js'
import { fixtureHead, fixtureResolveControllerChain } from './controller-head.js'
import { createFullIdentity, identityForGroup } from './device.js'
import {
  constructFromEngine,
  engineContext,
  engineKeyPackage,
  enginePrivatePackage,
  engineState,
  fixtureStateTokens,
} from './engine.js'

export const controllerSeed = new Uint8Array(32).fill(31)
export const inception = await createInception({ seed: controllerSeed, profile: 0 })
export const controllerID = didFromInception(inception.event)

export async function agent(seedByte: number): Promise<MultiKeyIdentity> {
  const privateKey = new Uint8Array(32).fill(seedByte)
  return await createFullIdentity({ privateKey })
}

export type BindingIssuer = { identity: MultiKeyIdentity; parent: string }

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
      log: asControllerLog(prefix),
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
  return rememberRawToken(
    await mintTrustedGrant({
      now: Date.now,
      signer: await createControllerIdentity({
        seed: controllerSeed,
        profile: 0,
        log: asControllerLog(prefix),
      }),
      controllerID,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      exp: now() + 7200,
    }),
  )
}

export async function lifecycleGroup(
  prefix: Array<SignedEvent> = [inception],
  controllerLog: ControllerLog = asControllerLog([inception]),
) {
  const identity = await agent(41)
  const tokens = new Map<string, string>()
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'lifecycle-ledger',
      controller: await bindingFor({ identity, prefix }),
      controllerLog,
      commitPolicy: () => 'accept',
      resolveLedgerEntries: async (ids) =>
        ids.map((id) => {
          const token = tokens.get(id)
          if (token == null) throw new Error('Missing test token')
          return token
        }),
    }),
  )
  return { group, identity, tokens }
}

export type AddMemberParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding: ControllerBinding
}

export async function addMember({ group, identity, binding }: AddMemberParams) {
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity, controller: binding }),
  )
  const result = await createCommit({
    context: {
      ...engineContext(group),
      authService: createDIDAuthenticationService({
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => ({ registry: group.registry, stage: 'full', mode: 'admit' }),
      }),
    },
    state: engineState(group),
    ratchetTreeExtension: true,
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: engineKeyPackage(bundle.publicPackage) },
      },
    ],
  })
  if (result.welcome == null) throw new Error('Missing Welcome')
  const context = nativeContext(
    nativeContext(
      await resolveMLSContext({
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: [...fixtureLookup().held.values()],
      }),
    ),
  )
  const joinedState = await joinGroup({
    context,
    welcome: result.welcome.welcome,
    keyPackage: engineKeyPackage(bundle.publicPackage),
    privateKeys: enginePrivatePackage(bundle.privatePackage),
  })
  const joined = await constructFromEngine({
    state: joinedState,
    context,
    credential: { id: identity.id, groupID: group.groupID },
    commitPolicy: group.commitPolicy,
    resolveLedgerEntries: group.resolveLedgerEntries,
  })
  await joined.bootstrapLedger({ tokens: group.ledgerTokens })
  return {
    group: await deriveGroup({
      group,
      state: result.newState as EngineState,
      capabilityTokens: [
        ...fixtureStateTokens({
          state: result.newState,
          ledger: group.ledger,
          available: new Map([...fixtureLookup().held, ...group.capabilityTokens]),
        }).values(),
      ],
    }),
    joined,
    message: encode(mlsMessageEncoder, result.commit),
  }
}

export async function enact(group: GroupHandle, tokens: Array<string>) {
  const result = await commitWithEntries({
    identity: identityForGroup(group),
    group,
    proposals: [],
    enacted: tokens,
    requireAdmin: false,
  })
  const derived = await deriveGroup({
    capabilityTokens: [...fixtureLookup().held.values()],
    group,
    state: nativeState(nativeState(result.state)),
  })
  await derived.applyLedgerEntries(result.enacted)
  return { group: derived, message: result.commit }
}

export function publish(tokens: Map<string, string>, entries: Array<string>) {
  for (const token of entries) tokens.set(ledgerEntryDigest(token), token)
}

export async function rawEnact(group: GroupHandle, tokens: Array<string>) {
  const head = readLedgerHead(group)
  if (head == null) throw new Error('Missing ledger head')
  const entries = tokens.map(ledgerEntryDigest)
  const extension = buildLedgerHeadExtension(extendHead({ head: head.head, entryIDs: entries }))
  const result = await createCommit({
    context: engineContext(group),
    state: engineState(group),
    authenticatedData: encodeControlEnvelope({ v: 1, entries }),
    extraProposals: [
      {
        proposalType: defaultProposalTypes.group_context_extensions,
        groupContextExtensions: {
          extensions: toEngineExtensions(
            group.extensions().map((held) => (held.type === extension.type ? extension : held)),
          ),
        },
      },
    ],
  })
  return encode(mlsMessageEncoder, result.commit)
}

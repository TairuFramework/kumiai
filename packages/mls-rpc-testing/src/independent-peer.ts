import type { MultiKeyIdentity } from '@kokuin/token'
import {
  CAPABILITY_TOKENS_EXTENSION_TYPE,
  type ControllerBinding,
  controlCapabilities,
  encodeControlEnvelope,
  type GroupExtension,
  type KeyPackageBundle,
  keyPackageBytes,
  makeMLSCredential,
  privateKeyPackageBytes,
} from '@kumiai/mls'
import { concatBytes } from '@sozai/bytes'
import {
  type ClientState,
  createGroup,
  decode,
  encode,
  generateKeyPackageWithKey,
  getCiphersuiteImpl,
  joinGroup,
  joinGroupExternal,
  keyPackageEncoder,
  type MlsContext,
  makeCustomExtension,
  mlsMessageDecoder,
  mlsMessageEncoder,
  privateKeyPackageEncoder,
  processMessage,
  unsafeTestingAuthenticationService,
  wireformats,
} from 'ts-mls'

export type IndependentPeerParams = {
  identity: MultiKeyIdentity
  controller?: ControllerBinding
  capabilityTokens?: Array<string>
  lifetime?: { notBefore: bigint; notAfter: bigint }
}

export type IndependentPeer = {
  context: MlsContext
  bundle: KeyPackageBundle
  adopt(state: ClientState): void
  create(groupID: string, extensions: Array<GroupExtension>): Promise<void>
  external(bytes: Uint8Array, resync: boolean): Promise<Uint8Array>
  process(bytes: Uint8Array): Promise<void>
  readonly state: ClientState
  welcome(bytes: Uint8Array): Promise<void>
}

export async function independentPeer({
  identity,
  controller,
  capabilityTokens = [],
  lifetime,
}: IndependentPeerParams): Promise<IndependentPeer> {
  const context: MlsContext = {
    cipherSuite: await getCiphersuiteImpl('MLS_256_XWING_AES256GCM_SHA512_Ed25519'),
    authService: unsafeTestingAuthenticationService,
  }
  const keys = await generateKeyPackageWithKey({
    lifetime,
    extensions: [
      makeCustomExtension({
        extensionType: CAPABILITY_TOKENS_EXTENSION_TYPE,
        extensionData: new TextEncoder().encode(JSON.stringify(capabilityTokens)),
      }),
    ],
    cipherSuite: context.cipherSuite,
    signatureKeyPair: {
      signKey: identity.writeKey.privateKey,
      publicKey: identity.writeKey.publicKey,
    },
    credential: {
      credentialType: 1,
      identity: makeMLSCredential({ identity, controller }),
    },
    capabilities: controlCapabilities(),
  })
  const payload = encode(privateKeyPackageEncoder, keys.privatePackage)

  const header = new Uint8Array(9)
  const view = new DataView(header.buffer)
  header[0] = 1
  view.setUint16(1, 1)
  view.setUint16(3, 1)
  view.setUint32(5, payload.length)
  const bundle = {
    publicPackage: keyPackageBytes(encode(keyPackageEncoder, keys.publicPackage)),
    privatePackage: privateKeyPackageBytes(concatBytes([header, payload])),
    ownerDID: identity.id,
  }
  let current: ClientState | undefined
  const peer: IndependentPeer = {
    context,
    bundle,
    adopt(state: ClientState) {
      current = state
    },
    async create(groupID: string, extensions: Array<GroupExtension>) {
      current = await createGroup({
        context,
        groupId: new TextEncoder().encode(groupID),
        keyPackage: keys.publicPackage,
        privateKeyPackage: keys.privatePackage,
        extensions: extensions.map(({ type, data }) =>
          makeCustomExtension({ extensionType: type, extensionData: data }),
        ),
      })
    },
    async external(bytes: Uint8Array, resync: boolean) {
      const message = decode(mlsMessageDecoder, bytes)
      if (message?.wireformat !== wireformats.mls_group_info) throw new Error('Missing GroupInfo')
      const joined = await joinGroupExternal({
        context,
        groupInfo: message.groupInfo,
        keyPackage: keys.publicPackage,
        privateKeys: keys.privatePackage,
        resync,
        authenticatedData: encodeControlEnvelope({ v: 1, tokens: capabilityTokens }),
      })
      current = joined.newState
      return encode(mlsMessageEncoder, joined.commit)
    },
    async process(bytes: Uint8Array) {
      const message = decode(mlsMessageDecoder, bytes)
      if (message == null || !('privateMessage' in message || 'publicMessage' in message))
        throw new Error('not a message')
      const result = await processMessage({ context, state: this.state, message })
      current = result.newState
    },
    get state(): ClientState {
      if (current == null) throw new Error('peer has not joined')
      return current
    },
    async welcome(bytes: Uint8Array) {
      const message = decode(mlsMessageDecoder, bytes)
      if (message?.wireformat !== wireformats.mls_welcome) throw new Error('missing Welcome')
      current = await joinGroup({
        context,
        welcome: message.welcome,
        keyPackage: keys.publicPackage,
        privateKeys: structuredClone(keys.privatePackage),
      })
    },
  }
  return peer
}

import {
  assertHubPublicKey,
  deriveChainID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  type HubKeyPair,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import {
  type CreateGroupParams,
  type CreateGroupResult,
  createGroup,
  deriveHubEpochKey,
  encodeGroupAnchor,
  type HubEpochKeyPair,
} from '@kumiai/mls'
import {
  CONTROLLER_KEY_ALGORITHM,
  type ControllerSigner,
  commitTopic,
  type RegistrationStore,
  rendezvousTopic,
} from '@kumiai/rpc'
import { createRuntime, type Runtime } from '@sozai/runtime'

export type CreateHubAnchoredGroupParams = Omit<CreateGroupParams, 'hub'> & {
  controllerSigner: ControllerSigner
  registrationStore: RegistrationStore
  prepare?: (created: CreateGroupResult) => Promise<CreateGroupResult>
  persist(result: CreateGroupResult): Promise<void>
}

export function createHubAnchoredGroupCreator(
  runtime: Runtime,
): (params: CreateHubAnchoredGroupParams) => Promise<CreateGroupResult> {
  return async ({ controllerSigner, registrationStore, persist, prepare, ...params }) => {
    const seed = new Uint8Array(32)
    let genesis: HubKeyPair | undefined
    let epoch: HubEpochKeyPair | undefined
    let recoverySecret: Uint8Array | undefined
    let rendezvous: HubKeyPair | undefined
    let result: CreateGroupResult
    try {
      runtime.getRandomValues(seed)
      genesis = hubKeyPairFromSeed(seed)
      seed.fill(0)
      const controller = await controllerSigner.controllerKey({
        genesisKey: { alg: CONTROLLER_KEY_ALGORITHM, bytes: genesis.publicKey.slice() },
      })
      if (controller.alg !== CONTROLLER_KEY_ALGORITHM)
        throw new TypeError('Unsupported hub controller algorithm')
      assertHubPublicKey(controller.bytes)
      const initialControllerKey = controller.bytes.slice()
      result = await createGroup({
        ...params,
        hub: { genesisKey: genesis.publicKey, initialControllerKey },
      })
      if (prepare != null) {
        const groupID = result.group.groupID
        const anchor = encodeGroupAnchor(result.group.anchor)
        result = await prepare(result)
        const preparedAnchor = encodeGroupAnchor(result.group.anchor)
        if (
          result.group.groupID !== groupID ||
          anchor.length !== preparedAnchor.length ||
          !anchor.every((byte, index) => byte === preparedAnchor[index])
        )
          throw new Error('Preparation must preserve group ID and anchor')
      }
      epoch = await deriveHubEpochKey({ handle: result.group })
      recoverySecret = await result.group.deriveRecoverySecret()
      rendezvous = deriveRendezvousKeyPair(recoverySecret)
      const signed = signHubStatement({
        secretKey: genesis.secretKey,
        statement: {
          kind: 'genesis',
          chainID: deriveChainID(genesis.publicKey),
          rootEpoch: epoch.epoch,
          rootKey: epoch.publicKey,
          rendezvousKey: rendezvous.publicKey,
          initialControllerKey,
          commitTag: commitTopic(recoverySecret),
          rendezvousTag: rendezvousTopic(recoverySecret),
        },
      })
      await registrationStore.put(encodeSignedHubStatement(signed))
    } finally {
      seed.fill(0)
      genesis?.secretKey.fill(0)
      epoch?.secretKey.fill(0)
      recoverySecret?.fill(0)
      rendezvous?.secretKey.fill(0)
    }
    await persist(result)
    return result
  }
}

export async function createHubAnchoredGroup(
  params: CreateHubAnchoredGroupParams,
): Promise<CreateGroupResult> {
  return createHubAnchoredGroupCreator(params.runtime ?? createRuntime())(params)
}

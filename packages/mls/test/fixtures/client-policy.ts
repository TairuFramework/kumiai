import type { ClientConfig, MlsContext } from 'ts-mls'

import { createMLSContext, resolveMLSContext } from '../../src/engine/group-context.js'
import { nativeContext } from '../../src/engine/native-state.js'
import type { GroupOptions } from '../../src/types.js'

export async function createClientPolicyContext({
  clientConfig,
  options,
}: {
  clientConfig: ClientConfig
  options?: GroupOptions
}): Promise<MlsContext> {
  const { cipherSuite } = nativeContext(nativeContext(await resolveMLSContext(options)))
  return nativeContext(
    nativeContext(createMLSContext(cipherSuite, undefined, clientConfig, options)),
  )
}

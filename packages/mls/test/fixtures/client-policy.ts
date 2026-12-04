import type { ClientConfig, MlsContext } from 'ts-mls'

import { createMlsContext, resolveMlsContext } from '../../src/engine/group-context.js'
import { nativeContext } from '../../src/engine/native-state.js'
import type { GroupOptions } from '../../src/types.js'

/** Build an isolated test context with a copied client policy before constructing a handle. */
export async function createClientPolicyContext({
  clientConfig,
  options,
}: {
  clientConfig: ClientConfig
  options?: GroupOptions
}): Promise<MlsContext> {
  const { cipherSuite } = nativeContext(nativeContext(await resolveMlsContext(options)))
  return nativeContext(
    nativeContext(createMlsContext(cipherSuite, undefined, clientConfig, options)),
  )
}

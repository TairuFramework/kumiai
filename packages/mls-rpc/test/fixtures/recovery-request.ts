import { decodeSignedToken, type MultiKeyIdentity, stringifyToken } from '@kokuin/token'
import { fromUTF, toUTF } from '@sozai/codec'

export async function withoutRecoveryDelegate(
  request: Uint8Array,
  identity: MultiKeyIdentity,
): Promise<Uint8Array> {
  const { delegateKey: _delegateKey, ...payload } = decodeSignedToken(toUTF(request)).payload
  return fromUTF(
    stringifyToken(await identity.signAuthorityToken({ payload, embedLongForm: true })),
  )
}

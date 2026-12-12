import { decodeSignedHubStatement, verifyHubStatement } from '@kumiai/hub-chain'
import { ControllerStaleError } from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'

import { adoptionFixture, adoptionKey } from './adoption-coordinator.js'

export async function adoptionChain(count: number) {
  const f = await adoptionFixture()
  await f.storage.port.clear(f.record.publishID)
  const records = Array.from({ length: count }, (_, index) => ({
    ...f.record,
    publishID: `p${index}`,
    parentNodeID: f.node(20 + index),
    childNodeID: f.node(21 + index),
    parentEpoch: index,
  }))
  for (const record of records) await f.storage.port.put(record)
  const adopted = new Map<string, string>()
  let sequence = 0
  let infos = 0
  const base = f.chain.info
  f.chain.info = async ({ chainID, nodes }) => {
    infos++
    const value = await base({ chainID })
    return {
      ...value,
      controllerSeq: sequence,
      ...(nodes == null
        ? {}
        : {
            nodes: nodes.map((nodeID) => ({
              nodeID,
              state: adopted.has(nodeID) ? ('superseded' as const) : ('live' as const),
              adoptedChild: adopted.get(nodeID) ?? null,
              head: null,
            })),
          }),
    }
  }
  f.chain.control = async ({ statement }) => {
    const value = verifyHubStatement({
      signed: decodeSignedHubStatement(statement),
      publicKey: adoptionKey(5).publicKey,
      kind: 'controllerAdoption',
    })
    if (value.seq !== sequence + 1) throw new ControllerStaleError('Stale sequence')
    adopted.set(toB64U(value.parent), toB64U(value.child))
    sequence++
    f.controls.push(statement.slice())
    return { adopted: true }
  }
  return { f, records, infos: () => infos }
}

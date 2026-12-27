import { parentPort, workerData } from 'node:worker_threads'
import { randomIdentity } from '@kokuin/token'
import { createHubServer } from '@kumiai/hub-http'
import { isVerifiableHubProcedure } from '@kumiai/hub-protocol'

export async function startHub(heartbeatIntervalMs: number) {
  const identity = randomIdentity()
  const server = await createHubServer({
    authorize: () => true,
    signReply: isVerifiableHubProcedure,
    db: ':memory:',
    identity,
    port: { port: 0 },
    hostname: '127.0.0.1',
    path: '/relay',
    transport: { heartbeatIntervalMs },
  })
  await server.listen()
  return { url: server.url, serverID: identity.id, dispose: () => server.dispose() }
}

if (workerData?.streamHub) {
  const { url, serverID } = await startHub(100)
  parentPort?.postMessage({ url, serverID })
}

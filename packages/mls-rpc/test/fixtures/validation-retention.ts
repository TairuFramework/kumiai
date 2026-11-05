import { Session } from 'node:inspector/promises'

/** Follow object properties and captured closure contexts, excluding module/global roots. */
export async function closurePrivateReferences(
  value: object,
  calibration = false,
): Promise<Array<string>> {
  const session = new Session()
  session.connect()
  const key = `validation-retention-${crypto.randomUUID()}`
  Object.defineProperty(globalThis, key, { value, configurable: true })
  const group = key
  try {
    const { result } = await session.post('Runtime.evaluate', {
      expression: `globalThis[${JSON.stringify(key)}]`,
      objectGroup: group,
    })
    const visited = await session.post('Runtime.evaluate', {
      expression: 'new WeakSet()',
      objectGroup: group,
    })
    const queue = [result]
    let count = 0
    const found = new Set<string>()
    while (queue.length > 0) {
      const current = queue.shift()
      if (
        current?.objectId === undefined ||
        (current.type !== 'object' && current.type !== 'function')
      )
        continue
      const seen = await session.post('Runtime.callFunctionOn', {
        objectId: current.objectId,
        functionDeclaration:
          'function(seen) { if (seen.has(this)) return true; seen.add(this); return false }',
        arguments: [{ objectId: visited.result.objectId }],
        returnByValue: true,
      })
      if (seen.result.value === true) continue
      if (++count > 2_000)
        throw new Error(`Validation closure traversal exceeded its bound: ${[...found].sort()}`)
      const properties = await session.post('Runtime.getProperties', {
        objectId: current.objectId,
        ownProperties: true,
      })
      // Vitest represents module scope as a Block containing its transformed imports.
      if (properties.result.some((property) => property.name.startsWith('__vite_ssr_'))) continue
      for (const property of properties.result) {
        const item = property.value
        if (item?.objectId === undefined) continue
        if (
          property.name === 'snapshot' ||
          property.name === 'built' ||
          property.name === 'journal'
        ) {
          found.add(property.name)
          if (property.name === 'snapshot') {
            const snapshot = await session.post('Runtime.getProperties', {
              objectId: item.objectId,
              ownProperties: true,
            })
            const commitOnce = snapshot.result.find((item) => item.name === 'commitOnce')?.value
            if (commitOnce?.objectId !== undefined) {
              const built = await session.post('Runtime.getProperties', {
                objectId: commitOnce.objectId,
                ownProperties: true,
              })
              if (built.result.some((item) => item.name === 'journal' && item.value?.objectId))
                found.add('snapshot.commitOnce.journal')
            }
          }
          if (found.size >= (calibration ? 4 : 1)) return [...found].sort()
          continue
        }
        if (item.description?.match(/^(Global|Module|Script)( |$)/)) continue
        if (item.subtype !== 'typedarray' && item.subtype !== 'arraybuffer') queue.push(item)
      }
      for (const property of properties.internalProperties ?? []) {
        if (property.name === '[[Scopes]]' || property.name === '[[Entries]]') {
          if (property.value !== undefined) queue.push(property.value)
        }
      }
    }
    return [...found].sort()
  } finally {
    Reflect.deleteProperty(globalThis, key)
    await session.post('Runtime.releaseObjectGroup', { objectGroup: group })
    session.disconnect()
  }
}

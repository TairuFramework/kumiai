import type { StandardSchemaV1 } from '@sozai/schema'

export type HubProtocolErrorParams = {
  procedure: string
  message: string
  issues: ReadonlyArray<StandardSchemaV1.Issue>
}

export class HubProtocolError extends Error {
  #procedure: string
  #issues: ReadonlyArray<StandardSchemaV1.Issue>

  constructor(params: HubProtocolErrorParams) {
    super(params.message)
    this.name = 'HubProtocolError'
    this.#procedure = params.procedure
    this.#issues = params.issues.map(({ message, path }) => ({
      message,
      path: path?.map((segment) => (typeof segment === 'object' ? { key: segment.key } : segment)),
    }))
  }

  get procedure(): string {
    return this.#procedure
  }

  get issues(): ReadonlyArray<StandardSchemaV1.Issue> {
    return this.#issues
  }
}

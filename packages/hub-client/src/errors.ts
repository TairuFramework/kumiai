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

export class HubIdentityChangedError extends Error {
  #expected: string
  #actual: string

  constructor(params: { expected: string; actual: string }) {
    super(`Hub identity changed from ${params.expected} to ${params.actual}`)
    this.name = 'HubIdentityChangedError'
    this.#expected = params.expected
    this.#actual = params.actual
  }

  get expected(): string {
    return this.#expected
  }

  get actual(): string {
    return this.#actual
  }
}

export class HubStoreChangedError extends Error {
  #expectedStoreID: string
  #observedStoreID: string

  constructor(params: { expectedStoreID: string; observedStoreID: string }) {
    super(`Hub store changed from ${params.expectedStoreID} to ${params.observedStoreID}`)
    this.name = 'HubStoreChangedError'
    this.#expectedStoreID = params.expectedStoreID
    this.#observedStoreID = params.observedStoreID
  }
  get expectedStoreID(): string {
    return this.#expectedStoreID
  }

  get observedStoreID(): string {
    return this.#observedStoreID
  }
}

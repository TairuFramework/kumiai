import { CodedError } from '@sozai/error'
import type { StandardSchemaV1 } from '@sozai/schema'

import { HubClientErrors } from './error-registry.js'

export type HubProtocolErrorParams = {
  procedure: string
  message: string
  issues: ReadonlyArray<StandardSchemaV1.Issue>
}

export class HubProtocolError extends CodedError {
  #procedure: string
  #issues: ReadonlyArray<StandardSchemaV1.Issue>

  constructor(params: HubProtocolErrorParams) {
    super(HubClientErrors.params('HUB_REPLY_INVALID', { message: params.message }))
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

export class HubStoreChangedError extends CodedError {
  #expectedStoreID: string
  #observedStoreID: string

  constructor(params: { expectedStoreID: string; observedStoreID: string }) {
    super(
      HubClientErrors.params('HUB_STORE_CHANGED', {
        message: `Hub store changed from ${params.expectedStoreID} to ${params.observedStoreID}`,
      }),
    )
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

import { describe, expect, test } from 'vitest'

import { isRemovedContainerError } from './global-setup.js'

const containerID = 'a'.repeat(64)
const otherContainerID = 'b'.repeat(64)

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(`(HTTP code ${statusCode}) no such container - ${message} `), {
    reason: 'no such container',
    statusCode,
    json: { message },
  })
}

describe('removed PostgreSQL container detection', () => {
  test('accepts Docker HTTP 404 for exactly the PostgreSQL container being stopped', () => {
    expect(
      isRemovedContainerError(dockerError(404, `No such container: ${containerID}`), containerID),
    ).toBe(true)
  })

  test.each([400, 401, 403, 409, 500, 503])(
    'rejects HTTP %s even when the container matches',
    (code) => {
      expect(
        isRemovedContainerError(
          dockerError(code, `No such container: ${containerID}`),
          containerID,
        ),
      ).toBe(false)
    },
  )

  test.each([
    ['another container', `No such container: ${otherContainerID}`],
    ['a shorter container ID', `No such container: ${containerID.slice(0, 12)}`],
    ['a longer container ID', `No such container: ${containerID}a`],
    ['another missing resource', `No such image: ${containerID}`],
    ['a generic missing endpoint', 'page not found'],
    ['an embedded container message', `daemon failure: No such container: ${containerID}`],
  ])('rejects HTTP 404 for %s', (_name, message) => {
    expect(isRemovedContainerError(dockerError(404, message), containerID)).toBe(false)
  })

  test.each([
    undefined,
    null,
    404,
    `No such container: ${containerID}`,
    new Error(`(HTTP code 404) no such container - No such container: ${containerID} `),
    { statusCode: '404', json: { message: `No such container: ${containerID}` } },
    { json: { message: `No such container: ${containerID}` } },
    { statusCode: 404 },
    { statusCode: 404, json: null },
    { statusCode: 404, json: `No such container: ${containerID}` },
    { statusCode: 404, json: {} },
  ])('rejects an unrecognised error shape (%#)', (error) => {
    expect(isRemovedContainerError(error, containerID)).toBe(false)
  })
})

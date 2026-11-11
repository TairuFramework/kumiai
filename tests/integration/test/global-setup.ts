import type { TestProject } from 'vitest/node'

type PostgresServer = { url: string; stop: () => Promise<void> }

let server: PostgresServer | null = null

export function isRemovedContainerError(error: unknown, containerID: string): boolean {
  // docker-modem preserves Docker's JSON response alongside the HTTP status.
  return (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    error.statusCode === 404 &&
    'json' in error &&
    typeof error.json === 'object' &&
    error.json !== null &&
    'message' in error.json &&
    error.json.message === `No such container: ${containerID}`
  )
}

async function startPostgres(): Promise<PostgresServer | null> {
  const url = process.env.HOZON_POSTGRES_URL?.trim()
  if (url) return { url, stop: async () => {} }
  try {
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql')
    const container = await new PostgreSqlContainer('postgres:18-alpine').start()
    return {
      url: container.getConnectionUri(),
      stop: async () => {
        try {
          await container.stop()
        } catch (error) {
          if (!isRemovedContainerError(error, container.getId())) throw error
        }
      },
    }
  } catch (cause) {
    if (process.env.CI === 'true') {
      throw new Error('Postgres is required when CI=true: set HOZON_POSTGRES_URL or run Docker', {
        cause,
      })
    }
    const reason = cause instanceof Error ? cause.message : String(cause)
    console.warn(
      `[integration] Postgres tests SKIPPED: HOZON_POSTGRES_URL is unset and no container could start (${reason})`,
    )
    return null
  }
}

export async function setup(project: TestProject): Promise<void> {
  server = await startPostgres()
  project.provide('postgresURL', server?.url ?? null)
}

export async function teardown(): Promise<void> {
  await server?.stop()
  server = null
}

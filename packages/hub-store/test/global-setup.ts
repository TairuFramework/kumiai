import { randomUUID } from 'node:crypto'
import { Kysely, sql } from '@hozon/db'
import { PostgresAdapter } from '@hozon/postgres'
import type { TestProject } from 'vitest/node'

type PostgresServer = { url: string; stop: () => Promise<void> }

let server: PostgresServer | null = null
let icuDatabase: string | null = null
const fileDatabasePrefix = `hub_file_${randomUUID().replaceAll('-', '').slice(0, 12)}_`

async function startPostgres(): Promise<PostgresServer | null> {
  const url = process.env.HOZON_POSTGRES_URL?.trim()
  if (url) return { url, stop: async () => {} }
  try {
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql')
    const container = await new PostgreSqlContainer('postgres:18-alpine').start()
    return {
      url: container.getConnectionUri(),
      stop: async () => {
        await container.stop()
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
      `[hub-store] Postgres tests SKIPPED: HOZON_POSTGRES_URL is unset and no container could start (${reason})`,
    )
    return null
  }
}

export async function setup(project: TestProject): Promise<void> {
  server = await startPostgres()
  project.provide('postgresURL', server?.url ?? null)
  project.provide('postgresFileDatabasePrefix', fileDatabasePrefix)
  let icuURL: string | null = null
  if (server != null) {
    const adapter = new PostgresAdapter({ url: server.url })
    const db = new Kysely({ dialect: adapter.dialect })
    const database = `hub_icu_${randomUUID().replaceAll('-', '')}`
    try {
      await sql`CREATE DATABASE ${sql.id(database)} TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'en'`.execute(
        db,
      )
      icuDatabase = database
      const url = new URL(server.url)
      url.pathname = `/${database}`
      icuURL = url.toString()
    } catch (error) {
      await server.stop()
      server = null
      throw new Error('ICU database is required when Postgres is available', { cause: error })
    } finally {
      await db.destroy()
    }
  }
  project.provide('postgresICUURL', icuURL)
}

export async function teardown(): Promise<void> {
  if (server != null) {
    const adapter = new PostgresAdapter({ url: server.url })
    const db = new Kysely({ dialect: adapter.dialect })
    try {
      const { rows } = await sql<{ datname: string }>`
        SELECT datname FROM pg_database WHERE starts_with(datname, ${fileDatabasePrefix})
      `.execute(db)
      const databases = rows.map((row) => row.datname)
      if (icuDatabase != null) databases.push(icuDatabase)
      for (const database of databases) {
        await sql`DROP DATABASE ${sql.id(database)} WITH (FORCE)`.execute(db)
      }
    } finally {
      await db.destroy()
    }
    icuDatabase = null
  }
  await server?.stop()
  server = null
}

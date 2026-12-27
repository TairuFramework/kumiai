import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HozonDB, Kysely, type StoreDefinition, sql } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import { PostgresAdapter } from '@hozon/postgres'
import { afterAll, inject } from 'vitest'

import { createHubStoreDefinition, HUB_STORE } from '../src/definition.js'
import type { HubTables } from '../src/tables.js'

declare module 'vitest' {
  // biome-ignore lint/style/useConsistentTypeDefinitions: module augmentation needs an interface.
  interface ProvidedContext {
    postgresURL: string | null
    postgresICUURL: string | null
    postgresFileDatabasePrefix: string
  }
}

type BackendOptions = {
  reuseSchema?: boolean
}

export type Backend = {
  name: 'node-sqlite' | 'postgres'
  open: () => Promise<HozonDB>
  createReopenable: () => Promise<() => HozonDB>
  cleanup: () => Promise<void>
}

export function postgresURL(): string | null {
  return inject('postgresURL')
}

function freshPrefix(): string {
  return `t${randomUUID().replaceAll('-', '').slice(0, 30)}`
}

function createSQLiteBackend(): Backend {
  const opened: Array<HozonDB> = []
  const directories: Array<string> = []
  const track = (db: HozonDB): HozonDB => {
    opened.push(db)
    return db
  }
  return {
    name: 'node-sqlite',
    open: async () => {
      return track(new HozonDB({ adapter: new NodeSQLiteAdapter({ database: ':memory:' }) }))
    },
    async createReopenable() {
      const directory = await mkdtemp(join(tmpdir(), 'kumiai-hub-store-'))
      directories.push(directory)
      const database = join(directory, 'hub.db')
      return () => track(new HozonDB({ adapter: new NodeSQLiteAdapter({ database }) }))
    },
    async cleanup() {
      await Promise.all(opened.splice(0).map((db) => db.close()))
      await Promise.all(
        directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
      )
    },
  }
}

const fileDatabaseURLs = new Map<string, Promise<string>>()

async function createFileDatabase(serverURL: string, icu: boolean): Promise<string> {
  const database = `${inject('postgresFileDatabasePrefix')}${randomUUID().replaceAll('-', '')}`
  const adapter = new PostgresAdapter({ url: serverURL })
  const db = new Kysely({ dialect: adapter.dialect })
  try {
    if (icu) {
      await sql`CREATE DATABASE ${sql.id(database)} TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'en'`.execute(
        db,
      )
    } else {
      await sql`CREATE DATABASE ${sql.id(database)}`.execute(db)
    }
  } finally {
    await db.destroy()
  }
  const url = new URL(serverURL)
  url.pathname = `/${database}`
  return url.toString()
}

function fileDatabase(serverURL: string, icu = false): Promise<string> {
  let pending = fileDatabaseURLs.get(serverURL)
  if (pending == null) {
    pending = createFileDatabase(serverURL, icu).catch((error) => {
      fileDatabaseURLs.delete(serverURL)
      throw error
    })
    fileDatabaseURLs.set(serverURL, pending)
  }
  return pending
}

export function icuBackend({ reuseSchema = false }: BackendOptions = {}): Backend | null {
  const url = inject('postgresICUURL')
  const createBackend = reuseSchema ? createSchemaBackend : createPostgresBackend
  return url == null ? null : createBackend(() => fileDatabase(url, true))
}

export function serializableBackend(): Backend | null {
  const url = postgresURL()
  return url == null
    ? null
    : createPostgresBackend(() => fileDatabase(url), {
        default_transaction_isolation: 'serializable',
      })
}

export function createPostgresBackend(
  resolveURL: () => Promise<string>,
  connection: Record<string, string> = {},
): Backend {
  const opened: Array<HozonDB> = []
  const openAt = async (tablePrefix: string): Promise<() => HozonDB> => {
    const url = await resolveURL()
    return () => {
      const adapter = new PostgresAdapter({ url, options: { connection, onnotice: () => {} } })
      const db = new HozonDB({ adapter, tablePrefix })
      opened.push(db)
      return db
    }
  }
  return {
    name: 'postgres',
    open: async () => (await openAt(freshPrefix()))(),
    createReopenable: () => openAt(freshPrefix()),
    async cleanup() {
      await Promise.all(opened.splice(0).map((db) => db.close()))
    },
  }
}

type FixtureTable = {
  name: string
  rows: Array<Record<string, unknown>>
}

type PostgresFixture = {
  tablePrefix: string
  tables: Array<FixtureTable>
}

function createSchemaBackend(resolveURL: () => Promise<string>): Backend {
  const fresh = createPostgresBackend(resolveURL)
  const available: Array<PostgresFixture> = []
  const leased = new Map<HozonDB, PostgresFixture>()
  let control: Kysely<unknown> | undefined

  async function connect() {
    const url = await resolveURL()
    control ??= new Kysely({
      dialect: new PostgresAdapter({ url, options: { max: 1, onnotice: () => {} } }).dialect,
    })
    return { url, db: control }
  }

  async function prepare(): Promise<PostgresFixture> {
    const { url, db } = await connect()
    const tablePrefix = freshPrefix()
    const migrated = new HozonDB({
      adapter: new PostgresAdapter({ url, options: { onnotice: () => {} } }),
      tablePrefix,
    })
    try {
      migrated.register(createHubStoreDefinition())
      await migrated.migrate()
      const { rows } = await sql<{ tablename: string }>`
        SELECT tablename FROM pg_tables
        WHERE schemaname = current_schema() AND starts_with(tablename, ${`${tablePrefix}_`})
        ORDER BY tablename
      `.execute(db)
      const tables: Array<FixtureTable> = []
      for (const { tablename } of rows) {
        const result = await sql<{ row: Record<string, unknown> }>`
          SELECT row_to_json(seed) AS row FROM ${sql.id(tablename)} AS seed
        `.execute(db)
        tables.push({ name: tablename, rows: result.rows.map(({ row }) => row) })
      }
      return { tablePrefix, tables }
    } finally {
      await migrated.close()
    }
  }

  async function reset(fixture: PostgresFixture): Promise<void> {
    const { db } = await connect()
    await db.transaction().execute(async (tx) => {
      await sql`TRUNCATE ${sql.join(fixture.tables.map(({ name }) => sql.id(name)))} RESTART IDENTITY`.execute(
        tx,
      )
      for (const table of fixture.tables) {
        if (table.rows.length === 0) continue
        await sql`
          INSERT INTO ${sql.id(table.name)}
          SELECT * FROM json_populate_recordset(NULL::${sql.id(table.name)}, ${JSON.stringify(table.rows)}::text::json)
        `.execute(tx)
      }
      await sql`
        UPDATE ${sql.id(`${fixture.tablePrefix}_hub_meta`)}
        SET value = ${randomUUID()} WHERE key = 'storeID'
      `.execute(tx)
    })
  }

  const backend: Backend = {
    name: 'postgres',
    async open() {
      try {
        const fixture = available.pop() ?? (await prepare())
        const { url } = await connect()
        const db = new HozonDB({
          adapter: new PostgresAdapter({ url, options: { onnotice: () => {} } }),
          tablePrefix: fixture.tablePrefix,
        })
        leased.set(db, fixture)
        return db
      } catch (cause) {
        throw new Error('Failed to prepare a migrated Postgres fixture', { cause })
      }
    },
    createReopenable: fresh.createReopenable,
    async cleanup() {
      const current = [...leased]
      leased.clear()
      const results = await Promise.allSettled([
        fresh.cleanup(),
        ...current.map(async ([db, fixture]) => {
          await db.close()
          await reset(fixture)
          available.push(fixture)
        }),
      ])
      const errors: Array<unknown> = []
      for (const result of results) {
        if (result.status === 'rejected') errors.push(result.reason)
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, 'Failed to reset migrated Postgres fixtures')
      }
    },
  }
  afterAll(async () => {
    try {
      await backend.cleanup()
    } finally {
      await control?.destroy()
    }
  })
  return backend
}

export function backends({ reuseSchema = false }: BackendOptions = {}): Array<Backend> {
  const url = postgresURL()
  const createBackend = reuseSchema ? createSchemaBackend : createPostgresBackend
  return url == null
    ? [createSQLiteBackend()]
    : [createSQLiteBackend(), createBackend(() => fileDatabase(url))]
}

const TABLES_PROBE = 'kumiai-hub-tables-probe'

const tablesProbe: StoreDefinition<HubTables, Kysely<HubTables>> = {
  name: TABLES_PROBE,
  migrations: {},
  dependsOn: [HUB_STORE],
  createAPI: (db) => db,
}

export async function hubTables(db: HozonDB): Promise<Kysely<HubTables>> {
  db.register(tablesProbe)
  return await db.getStore<Kysely<HubTables>>(TABLES_PROBE)
}

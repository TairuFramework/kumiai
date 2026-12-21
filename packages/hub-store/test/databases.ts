import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HozonDB, Kysely, type StoreDefinition, sql } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import { PostgresAdapter } from '@hozon/postgres'
import { inject } from 'vitest'

import { HUB_STORE } from '../src/definition.js'
import type { HubTables } from '../src/tables.js'

declare module 'vitest' {
  // biome-ignore lint/style/useConsistentTypeDefinitions: module augmentation needs an interface.
  interface ProvidedContext {
    postgresURL: string | null
    postgresICUURL: string | null
    postgresFileDatabasePrefix: string
  }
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

export function icuBackend(): Backend | null {
  const url = inject('postgresICUURL')
  return url == null ? null : createPostgresBackend(() => fileDatabase(url, true))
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

export function backends(): Array<Backend> {
  const url = postgresURL()
  return url == null
    ? [createSQLiteBackend()]
    : [createSQLiteBackend(), createPostgresBackend(() => fileDatabase(url))]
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

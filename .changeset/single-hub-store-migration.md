---
"@kumiai/hub-store": minor
---

BREAKING: the store has one migration, `0-init`, that creates all its tables. The tables do not change. Databases with the former separate migrations are not upgraded: opening one throws `SchemaVersionError`, and a new database is needed.

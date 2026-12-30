# Design

## Goals

1. Click a table and see its rows, with nothing in between.
2. Make it hard to change the wrong data.
3. Let Claude help without giving it more than you chose.

## Structure

```
Desktop app (Electron, React) --+
Command line -------------------+--> engine --> MySQL / Postgres / SQL Server
MCP server (for Claude Code) ---+
```

Everything goes through the engine, so its rules hold everywhere. In the app, database access stays in the main process and the window only gets results. The app and the MCP server read the same saved connections, and neither needs the other to be running.

Passwords are in the macOS Keychain. The other details of a connection are in `~/Library/Application Support/DB Studio`.

## Who can change what

| | Dev and stage | Prod |
|---|---|---|
| Claude | Read only | Read only |
| You | Read, and write after a check | Read only |

A read-only query has three layers: a login that can only read, a read-only transaction (rolled back on SQL Server, which has none), and for Claude a check that accepts one `SELECT` on this database and refuses everything it isn't sure about.

On dev and stage you may use a login that can write. Claude then sees the structure at most.

## Changing data

- **Edits in the grid** wait until you review them. They are saved in one transaction or not at all. If a row changed since it was loaded, nothing is saved.
- **A typed `UPDATE` or `DELETE`** is run and rolled back first, to show the old and new values. This needs one table with a primary key, at most 500 rows, and no triggers or cascading links. Otherwise the app says why, and asks before it runs.
- **Undo** lasts until the app closes, and is refused if a row changed again.

## Speed

A database behind SSH can be a quarter of a second away, so the number of round trips decides how fast the app feels.

- Each tab has its own database session, so a slow query never holds up another tab. It also makes `BEGIN` and temporary tables work as expected.
- One connection is opened ahead of time for the next tab.
- Table and column names are kept on disk, so the list shows at once. Rows you saw earlier are kept in memory only, and shown with their age while new ones load.

## Find an ID

It searches the open database: columns with an index, and tables up to about 20,000 rows. Larger tables are read only when you ask, because that is slow for the server. It skips views, JSON, binary columns, and numbers in columns that aren't named like an ID.

## Choices you might wonder about

- Links between tables come only from foreign keys declared in the database.
- Dates show the exact value, not "2 hours ago", because a database date often has no time zone.
- Linked rows have no count, because counting is slow on large tables.
- Export covers the rows that are loaded.

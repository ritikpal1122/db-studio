<img src="docs/images/icon.png" width="96" alt="">

# DB Studio

A fast Mac app for MySQL, Postgres and SQL Server that shows you what a change will do before it happens. Claude can help write queries, if you let it.

![An UPDATE typed in DB Studio, the old and new prices shown before it runs, the change undone, then the map of linked tables](docs/images/demo.gif)

## What it does

- **See rows at once.** Click a table and its rows appear. Linked IDs show the name behind them, and a click opens that row.
- **Read a whole row.** A panel you can resize shows every field, lets you search them, and lays out JSON.
- **Write SQL in a fresh tab.** Your recent and saved queries are right below the editor.
- **Filter without SQL.** Pick a column, a condition and a value, or type something like `delivered with total over 400`.
- **Check a change before it runs.** An `UPDATE` or `DELETE` first shows the rows it touches, with old and new values. Afterwards you can undo it.
- **Follow an ID.** Paste an ID to see every table that uses it, then go on from there.
- **See how tables are linked.** The map shows the whole database, or one table and its links. It also finds likely links that the database doesn't declare.
- **Keep prod safe.** A connection marked Prod is red and locked. Nothing can be changed there.
- **Keep several databases open**, directly or through SSH.
- **Ask Claude**, using the Claude Code sign-in on your Mac. It is off until you turn it on for a connection.

| Check a change | Follow an ID |
|---|---|
| ![Four products with old and new prices, before the update runs](docs/images/preview-light.png) | ![One order ID found in four tables](docs/images/find-id-light.png) |

**How the tables are linked**

![Seven tables of a shop, joined by lines that show their links](docs/images/map-light.png)

## Install

**[Download DB Studio](https://github.com/ritikpal1122/db-studio/releases/latest)** for your Mac: `apple-silicon` for an M1 chip or newer, `intel` for an older one. Unzip it and drag DB Studio to Applications.

The app isn't signed with an Apple Developer ID, so macOS blocks it the first time. Try to open it once, then go to System Settings, Privacy & Security, and choose **Open Anyway**.

### Build it yourself

You need a Mac and [Node.js](https://nodejs.org) 22.13 or later:

```bash
npm install
npm run app:package
```

That makes `DB Studio.app` in `packages/app/out`. Drag it to Applications. To run it without making an app, use `npm run app`.

### Try it with sample data

With Docker running, `npm run demo` starts a small made-up shop on your Mac. In the app, add a connection:

| Field | Value |
|---|---|
| Database | MySQL |
| Host and port | `127.0.0.1`, `43307` |
| Database name | `shop` |
| User and password | `demo`, `demo` |

The app points out that this login can also change data. Choose **Use this login**. `npm run demo:down` removes the shop again.

## Shortcuts

| Keys | |
|---|---|
| ⌘K | Go to a table |
| ⇧⌘F | Find an ID in every table |
| ⌘O | Open another database on the same server |
| ⌘T, ⌘W | New query, close tab |
| ⌘Return | Run the statement at the cursor, or the selection |
| ⌘E | Show or hide the SQL of an open table |
| ⌘S | Review your changes |
| ⌘R | Run again |
| ⇧⌘L | Switch between light and dark |

## What protects your data

1. **The login.** Use one that can only read. Prod requires it. On dev and stage you can also use one that can write.
2. **A read-only transaction** for everything Claude runs, and for looking at tables. On SQL Server it is one that is always rolled back.
3. **A check on every query from Claude** that accepts one `SELECT` and refuses anything it isn't sure about.

Passwords stay in the macOS Keychain. The app has no account, no tracking and no server of its own.

To make a read-only login on MySQL:

```sql
CREATE USER 'reader'@'%' IDENTIFIED BY '...';
GRANT SELECT ON shop.* TO 'reader'@'%';
```

## Claude

You choose what Claude sees, for each connection:

| Level | Claude can |
|---|---|
| Off | Not see the connection at all. This is the default. |
| Structure only | See table and column names, and write queries for you to run |
| Structure and rows | Also run read-only queries from Claude Code, at most 500 rows and 30 seconds each. The rows are sent to Claude. |

Inside the app Claude never runs a query and never gets rows. To use your connections from Claude Code:

```bash
npm install && npm run build
claude mcp add --scope user db-studio -- "$PWD/packages/mcp/dist/main.js"
```

These limits cover DB Studio's own tools. Claude Code can also use a terminal, which they don't cover.

There is a command line too: `npx db-studio add`, `npx db-studio access shop-dev structure`, `npx db-studio history`.

## Not there yet

- Windows and Linux
- An app signed with an Apple Developer ID
- Windows or Azure AD sign-in for SQL Server

## Help out

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see [SECURITY.md](SECURITY.md).

[MIT licence](LICENSE)

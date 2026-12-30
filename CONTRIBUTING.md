# Contributing

Bug reports and pull requests are welcome. For a larger change, open an issue first so we can agree on it.

## Set up

```bash
npm install
npm run app        # build and open the app
npm run demo       # a made-up shop to try it on, needs Docker
```

## Where things are

| Folder | What it holds |
|---|---|
| `packages/engine` | Connections, SSH, queries and all safety rules. No UI. |
| `packages/app` | The Mac app, with Electron and React |
| `packages/mcp` | Tools for Claude Code |
| `packages/cli` | The `db-studio` command |
| `demo`, `test-db` | Sample data, and the databases the tests use |

[docs/design.md](docs/design.md) explains the main decisions.

## Tests

```bash
npm test             # no databases needed
npm run db:up        # test databases in Docker
npm run test:db
npm run test:app     # clicks through the app itself
npm run db:down
```

Changed how something looks? Run `npm run demo`, then `npm run screenshots`, and include the new pictures.

## Branches and releases

- `main` is where work goes. Open pull requests against it.
- `prod` is what people download. Every push to it is a release.

To release: raise `version` in `packages/app/package.json` on `main`, then open a pull request from `main` to `prod` and merge it with a merge commit. GitHub runs the tests, builds the app, opens it on both kinds of Mac and adds it to the Releases page. A version that is already out is refused.

To try the build without releasing, run the **Release** workflow by hand on `main`.

## Please keep

- Safety rules in the engine, so the app and Claude Code can't get around them. Each one needs a test that tries to break it.
- Passwords out of files, logs, errors and anything sent to Claude.
- Both themes readable, and everything usable from the keyboard.
- Real data out of tests, screenshots and issues.

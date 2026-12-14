# SamShell

Portable Windows app: tabbed SSH terminal + SFTP file manager (Electron, React, TypeScript, ssh2, xterm).
`README.md` is the user guide and describes how every feature behaves; `docs/research.md` (Italian) has the sources.

## Keep this file up to date

Update this file in the same change whenever you add or change something it describes (commands, layout, conventions,
release steps) or learn a pitfall worth knowing. Do it without being asked. Keep it short: feature behaviour belongs in
`README.md`.

## Commands (PowerShell)

```powershell
npm ci                                    # install; the clipboard addon needs MSVC Build Tools 2022
npm run dev                               # app in development mode
npm test                                  # vitest, with an in-process SSH/SFTP server
npx vitest run tests/sessions.test.ts     # one test file
npm run typecheck                         # node and web tsconfigs
npm run dist                              # release\SamShell-<version>-portable.exe
node scripts/test-sshd.mts 2222           # manual test server, user tester / secret
```

Electron 45 has no `postinstall`, so `npm ci` leaves no binary and `electron-vite` fails with `Error: Electron uninstall`;
`predev` runs `install-electron` for that.

There is no linter or formatter. Before finishing: `npm run typecheck` and `npm test`.

## Layout

| Path | Content |
| --- | --- |
| `src/main` | Electron main process: SSH, SFTP, transfers, vault, sessions, tunnels, IPC handlers (`index.ts`) |
| `src/preload` | `window.workbench` bridge, limited to the listed IPC channels |
| `src/renderer/src` | React UI (sandboxed, no Node) |
| `src/shared` | Types and pure logic used by both sides (`@shared/*`) |
| `src/native/wbclip.cc` | Windows clipboard, drag and drop, DPAPI; built by `scripts/build-native.mjs` |
| `tests` | Vitest tests; `tests/helpers` has the test server |
| `build` | Icons and the NSIS launcher of the portable exe |

## Conventions

- UI text and error messages shown to the user are in Italian. Code, comments, commits and `README.md` are in English.
- Style: no semicolons, single quotes, 2 spaces, lines up to about 160 characters. LF line endings.
- New IPC channel: add it to the interface in `src/shared/ipc.ts` (`InvokeChannels`, `SendChannels` or
  `EventChannels`), to the matching `*_CHANNELS` array below it, and register the handler with `handle()` in
  `src/main/index.ts`.
- Secrets stay in the main process: never send them to the renderer and never write them unencrypted. Stored passwords
  go only through the vault.
- The app is portable: persisted data goes in the folder from `resolveDataPaths()` (`src/main/paths.ts`), not directly
  in `%APPDATA%`. `SSHWB_DATA_DIR` overrides it.
- The native addon is optional: the app must keep working when it can't be loaded.
- Parsers of external formats (ssh config, PuTTY, WinSCP, MobaXterm) are pure functions with tests; keep file and
  registry access outside them.
- When a user-visible feature changes, update `README.md`.

## Git and releases

- The repository uses SHA-256 object ids (the release workflow fetches with plain git for this reason).
- A release is a `Release X.Y.Z` commit that bumps `package.json` and `package-lock.json`; pushing the tag `vX.Y.Z`
  makes GitHub Actions build the exe and publish it. Commit, tag and push only when asked.

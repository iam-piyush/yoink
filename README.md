# yoink

![yoink by Piyush Kumar @iam-piyush](assets/yoink-banner.svg)

I built yoink because I wanted a fast, open-source download manager like IDM that runs locally on macOS, Windows, and Linux without Electron, Tauri, or any cloud account.

It has three parts:

- A **Python local agent** (`apps/backend`) that handles the actual HTTP/HTTPS downloads, parallel segments, retries, queue, and SQLite history.
- A **Next.js web dashboard** (`apps/web`) where you track speed, manage queues, inspect segments, and change settings.
- A **Chrome/Chromium MV3 extension** (`apps/extension`) that hands supported downloads straight to the local agent through Native Messaging.

No telemetry, no external servers, and your files stay directly on your machine.

## Screenshots

### Overview

![yoink dashboard overview](assets/screenshots/overview.webp)

### Live segmentation and connection controls

![yoink download detail page showing live 64-connection segment progress map and byte ranges](assets/screenshots/segmentation.webp)

### Throughput analytics and live stream

![yoink analytics dashboard showing total bytes, peak rate, average completed speed, live stream canvas, and historical throughput chart](assets/screenshots/analytics.webp)

### Browser integration settings

![yoink browser integration screen showing interception mode options, native host setup steps, and Chrome MV3 constraints](assets/screenshots/browser-integration.webp)

## What it does

- **Multi-connection HTTP/HTTPS downloads**: Checks `Accept-Ranges` and real HTTP `206` responses first, then splits supported files across up to 64 connections. If a server ignores `Range` or returns inconsistent ranges, it falls back to a single stream.
- **Dynamic chunk splitting and auto-tune**: Active large transfers can split remaining byte ranges on the fly, and you can switch connection counts (`Auto`, `4`, `8`, `16`, `32`, `64`) without losing progress.
- **Pause, resume, and crash recovery**: Saves byte ranges and server validators (`ETag`, `Last-Modified`) in SQLite. If the remote file changes before resume, yoink stops with an error instead of corrupting the partial file.
- **Retries and speed limits**: Uses exponential backoff, separates retryable vs permanent errors, and supports both global and per-download bandwidth limits.
- **Queues, scheduling, and categories**: Priority queue (`1` to `10`), optional scheduled start time, conflict policies (`rename`, `skip`, `overwrite`), and auto-categorization (`Documents`, `Videos`, `Music`, `Archives`, `Software`, `Images`, `Other`).
- **Honest checksum checks**: Verifies SHA-256 only when you supply an expected hash or the server sends a digest header, and labels those states separately.
- **Chrome integration with fallback**: Supports `always`, `ask`, `browser`, and `paused` modes through `com.yoink.native_host`. If the local agent is offline or rejects a link, Chrome keeps the download.
- **Local-first security**: Binds only to `127.0.0.1`, protects local API and WebSocket calls with a generated bearer token (`0600`), blocks private/loopback SSRF targets by default, sanitizes filenames, rejects symlink escapes, and strips auth headers on cross-origin redirects.

## Prerequisites

- **Python** 3.12 or newer
- **Node.js** 20 or newer with `npm`
- **Google Chrome** (or another Chromium browser such as Brave or Edge) if you want browser interception

## Quick start

Clone the repository and run one command. No `sudo` or Administrator rights are needed.

### macOS and Linux

Start yoink from the repository root:

```bash
./start.sh
```

Or with `make`:

```bash
make start
```

On the first run, `start.sh` checks Python and Node, creates `apps/backend/.venv`, installs dependencies, builds the extension (`apps/extension/dist`) and dashboard (`apps/web/.next`), creates `apps/web/.env.local` for local auto-pairing, starts both services, and opens `http://127.0.0.1:3000`. Press `Ctrl+C` to stop them cleanly.

Useful flags:

```bash
./start.sh --ext-id EXTENSION_ID   # Register Chrome Native Messaging host for your ID
./start.sh --rebuild               # Force rebuild of extension and dashboard
./start.sh --no-open               # Start without opening a browser tab
./start.sh --stop                  # Stop background processes started by start.sh
```

### Windows

Double-click `start.bat`, or run it from Command Prompt or PowerShell:

```bat
start.bat
```

To register the Chrome Native Messaging host in the same command, pass your Extension ID:

```bat
start.bat -ExtensionId EXTENSION_ID
```

## Connect the Chrome extension

Chrome does not allow scripts to install unpacked extensions silently, so this step is done once in Chrome.

1. Run `./start.sh` (or `start.bat` on Windows) so `apps/extension/dist` is built.
2. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
3. Click **Load unpacked** and select `apps/extension/dist`.
4. yoink automatically opens its settings page and scrolls to the Native Host command for your OS with your 32-character Extension ID already filled in.
5. Run that command from the **yoink repository root**:

   macOS:

   ```bash
   ./scripts/macos/install-native-host.sh EXTENSION_ID
   ```

   Linux:

   ```bash
   ./scripts/linux/install-native-host.sh EXTENSION_ID
   ```

   Windows (PowerShell):

   ```powershell
   .\scripts\windows\install-native-host.ps1 -ExtensionId EXTENSION_ID
   ```

   Replace `EXTENSION_ID` with the 32 lowercase characters (`a`–`p`) shown in `chrome://extensions` or on the extension settings page.

6. Click **Ping Host** on the extension settings page. You should see `ONLINE` once both the host and local agent are running.

## Common commands

On macOS and Linux, the `Makefile` wraps the main tasks:

| Command | What it does |
| --- | --- |
| `make start` | Set up if needed, build, and start backend + dashboard |
| `make setup` | Install Python, extension, and web dependencies |
| `make build` | Build `apps/extension/dist` and `apps/web/.next` |
| `make native-host EXT_ID=EXTENSION_ID` | Register `com.yoink.native_host` for your extension |
| `make doctor` | Check config, permissions, SQLite WAL mode, and manifests |
| `make test` | Run backend pytest, extension tests, and web typecheck |
| `make stop` | Stop services launched by `start.sh` |
| `make clean` | Delete `.next`, `dist`, and `dist-tests` build outputs |

## Project layout

```text
apps/
  backend/      FastAPI agent, HTTP/HTTPS download engine, SQLite DB, native host CLI
  web/          Next.js 15 dashboard (App Router, TypeScript, Tailwind CSS)
  extension/    Chrome Manifest V3 extension (zero runtime dependencies)
packages/
  shared-contracts/   Shared JSON schemas and TypeScript DTOs
scripts/
  macos/        Install, native host registration, and uninstall scripts
  linux/        Install, native host registration, and uninstall scripts
  windows/      PowerShell install, native host, launcher, and uninstall scripts
tests/          Backend, engine, security, and mock server test suites
```

## Troubleshooting

- **`no such file or directory: ./scripts/macos/install-native-host.sh`**: Run the command from inside the yoink repository folder (where `start.sh` and `scripts/` live), not from `~/Downloads` or another folder.
- **Dashboard shows `UNPAIRED` or `TOKEN REJECTED`**: Run `apps/backend/.venv/bin/yoink token` (or check `~/.yoink/auth.token`) and paste it under **Settings** in the dashboard. If you want automatic loopback pairing, verify `YOINK_AUTO_PAIR=true` is set in `apps/web/.env.local` and restart the dashboard.
- **Extension says `HOST OFFLINE`**: Confirm the Extension ID you registered matches `chrome://extensions`, reload the extension, and run `make doctor` (or `yoink doctor`) to check manifest status.
- **Port `47620` or `3000` already in use**: Run `./start.sh --stop` (or `start.bat -Stop`) to stop the previous yoink process.

## Known limitations

- **Not a one-click store install yet**: Loading `apps/extension/dist` in Developer mode is for local/dev use. Consumer distribution requires publishing the signed extension on the Chrome Web Store.
- **Direct HTTP/HTTPS files only**: `blob:` and `data:` URLs stay in Chrome. DRM, encrypted MSE, and HLS/DASH streaming platforms (including YouTube) are not supported.
- **No cookie extraction**: yoink does not read browser `HttpOnly` cookies automatically. Downloads behind login sessions may need custom headers or Chrome's built-in downloader.
- **Chrome MV3 timing**: `downloads.onDeterminingFilename` fires after Chrome starts fetching the file, so a small initial chunk may transfer before handoff.
- **Windows scripts**: `start.bat` and `scripts/windows/setup-and-start.ps1` have not been tested on a Windows machine yet.
- **Security review**: This project has not undergone an external third-party security audit.

## Contributing

Bug reports, fixes, and PRs are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before opening a PR.

For security issues, do not open a public issue. Follow [SECURITY.md](SECURITY.md).

## License

Licensed under the [Apache License 2.0](LICENSE). yoink is an independent open-source project.

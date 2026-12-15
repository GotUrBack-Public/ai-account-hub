<div align="center">

# AI Account Hub

<p align="center">
  <img src="icon.png" width="96" height="96" alt="AI Account Hub">
</p>

### Stop juggling browser profiles for Claude, ChatGPT, and Gemini. Switch accounts in one keystroke.

[![CI](https://github.com/Venomous-pie/ai-account-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/Venomous-pie/ai-account-hub/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Venomous-pie/ai-account-hub?color=blue&label=Release)](https://github.com/Venomous-pie/ai-account-hub/releases/latest)
[![Electron 33](https://img.shields.io/badge/Electron-33-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![Node.js 18+](https://img.shields.io/badge/Node.js-18+-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Windows-lightgrey)](https://github.com/Venomous-pie/ai-account-hub)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)

**One desktop shell for all your AI accounts.** AI Account Hub isolates each account in its own Chromium partition, tracks rolling rate-limit windows passively, and rotates to your next fresh account with `Alt+N`.

[Download](https://github.com/Venomous-pie/ai-account-hub/releases/latest) · [Report Bug](https://github.com/Venomous-pie/ai-account-hub/issues/new?template=bug_report.yml) · [Request Feature](https://github.com/Venomous-pie/ai-account-hub/issues/new?template=feature_request.yml)

<a href="https://github.com/Venomous-pie/ai-account-hub/stargazers">
  <img src="https://img.shields.io/github/stars/Venomous-pie/ai-account-hub?style=for-the-badge&logo=github&color=E3B341&label=Star%20Repo" alt="Star on GitHub" />
</a>

</div>

---

## Table of Contents

- [Download](#download)
- [Features](#features)
- [How It Works](#how-it-works)
- [Installation Guide](#installation-guide)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [Project Structure](#project-structure)
- [Testing](#testing)
- [Contributing](#contributing)
- [License](#license)

---

## Download

Grab the latest prebuilt binary from [GitHub Releases](https://github.com/Venomous-pie/ai-account-hub/releases/latest) (all release assets are verified in `SHA256SUMS.txt`):

| Platform | Package | Notes |
| :--- | :--- | :--- |
| **Linux** | `.AppImage` / `.tar.gz` | Standalone bundle; supports Firefox WAL sync and `.desktop` integration |
| **Windows** | `.exe` (Installer / Portable) | NSIS installer with Desktop/Start Menu shortcuts, or standalone portable executable |

---

## Features

- **Isolated accounts with shared Google SSO.** Each slot runs in its own Chromium partition (`persist:acct_<id>`). Sign into Google once per slot to authenticate Gemini and unlock one-click Google OAuth on Claude and ChatGPT without cross-account leakage.
- **Zero-delay provider switching.** Keep Claude, ChatGPT, and Gemini open in a fullscreen-first shell with per-provider active account memory or optional synchronized switching.
- **Usage & availability matrix.** View rolling-window message counts, scraped usage meters, SSO badges, daily totals, and live cooldown timers side by side, and jump to any cell in one click.
- **Smart cooldown rotation.** Tracks outgoing completions, HTTP `429` responses, and in-page limit banners against each provider's window (`5h` Claude, `5h` ChatGPT, `24h` Gemini), rotating to the next available account on `Alt+N`.
- **Cross-account & cross-AI shared context.** Captures prompts, responses, canonical code artifacts, tool-call scripts (including mid-stream Python/JS scripts interrupted by a rate limit), and uploaded files across Claude, ChatGPT, and Gemini so you can rotate accounts or switch providers and continue prompting without losing state.
- **Projects & token-pruned handoffs.** Organize persistent workspaces in the **Projects** tab (or track a single active session with unsaved-data warnings before starting a new chat). On switch, a just-in-time Smart Context Compiler injects only relevance-scored files and revision deltas rather than dumping raw transcripts.
- **Out-of-band Firefox OAuth & WAL sync.** Intercepts embedded Google sign-ins before Chromium blocks them, completes login in Firefox, and live-syncs SQLite WAL cookies back into Electron.
- **Fast account onboarding.**
  - **Rapid Stream Mode**: Creates a slot, opens login immediately, detects the signed-in email, and advances to the next slot automatically.
  - **Bulk Provisioning**: Imports `email@domain.com`, `Label <email@domain.com>`, or numbered lists with deduplication and a guided sign-in queue.
  - **One-Click Firefox Sync**: Imports sessions and Multi-Account Containers (`containers.json`) from native, Snap, and Flatpak Firefox profiles on Linux.

---

## How It Works

```mermaid
flowchart LR
  subgraph Shell["Electron Main & Shell UI"]
    UI["Renderer UI (index.html / renderer.js)"]
    Store["AccountStore (state.json)"]
    Pool["LRU WebContentsView Pool (Max 8 Warm Views)"]
    Net["webRequest Telemetry & OAuth Interceptor"]
  end

  subgraph Partitions["Isolated Chromium Partitions"]
    P1["persist:acct_1 (Claude / ChatGPT / Gemini)"]
    P2["persist:acct_N (Claude / ChatGPT / Gemini)"]
  end

  subgraph FirefoxBridge["Firefox Auth & Importer Bridge"]
    FF["Managed or User Firefox Profile"]
    SQLite["cookies.sqlite + webappsstore.sqlite (-wal / -shm)"]
  end

  UI <-->|"Context-Isolated IPC"| Store
  Store --> Pool
  Pool --> P1
  Pool --> P2
  Net -->|"POST 2xx / HTTP 429"| Store
  P1 & P2 -->|"DOM Usage & Reset Parser"| Store
  Net -->|"Intercept accounts.google.com"| FF
  FF --> SQLite
  SQLite -->|"Live Snapshot & Cookie Normalization"| P1 & P2
```

- **LRU `WebContentsView` Pool**: Keeps up to 8 `(provider, account)` views warm in memory for instant switching without tearing down DOM or active streams, evicting older views cleanly while preserving partition storage.
- **Non-Locking SQLite WAL Sync**: Copies `cookies.sqlite` and `webappsstore.sqlite` along with `-wal` and `-shm` sidecars into a temp directory before reading, normalizing expiry units, Mozilla `SameSite` flags, and `__Host-`/`__Secure-` rules while stripping Cloudflare bot tokens (`cf_clearance`, `__cf_bm`).
- **Dual-Layer Telemetry**: Pairs debounced `session.webRequest.onCompleted` listeners with a preload DOM observer (`preload-ai.js`) that parses both relative durations and wall-clock reset times.
- **Three-Tier Rotation**: `findNextAvailableAccount` checks `fresh` accounts (zero usage in the active window, round-robin), falls back to `least_used` (lowest count and oldest `lastUsedAt`), and surfaces the earliest reset timestamp under `all_cooldown`.
- **Smart Context Compiler & Interrupted Tool-Call Recovery**: Deduplicates generated files to their latest canonical revision, strips superseded code blocks from historical turns, recovers truncated mid-limit `tool_use` scripts, and compiles per-view revision deltas just-in-time on prompt submission.
- **SPA-Safe Login Pre-Fill**: Sets email fields through `HTMLInputElement.prototype.value` and dispatches synthetic `input`/`change` events so React and SPA forms pick up pre-filled values.

---

## Installation Guide

### Prebuilt Binaries

Prebuilt packages bundle the Electron `33.4.11` runtime and require no separate Node.js, npm, or Python installation.

#### Windows

- **Installer**: Run `AI Account Hub Setup <version>.exe` to install with Start Menu and Desktop shortcuts.
- **Portable**: Run `AI Account Hub <version>.exe` directly without installing.

#### Linux

- **AppImage**: Make executable and run:

```bash
chmod +x <package>.AppImage
./<package>.AppImage
```

- **Archive (`.tar.gz`)**: Verify checksums, extract, and launch:

```bash
sha256sum -c SHA256SUMS.txt
tar -xzf <package>.tar.gz
cd <extracted-dir>
./ai-hub
```

### Prerequisites (From Source)

- **Node.js**: v18.0 or newer
- **Firefox**: Optional, required only for Firefox profile sync and out-of-band Google OAuth

### Run from Source

#### Windows

```powershell
git clone https://github.com/Venomous-pie/ai-account-hub.git
cd ai-account-hub
npm install
npm start
```

#### Linux

```bash
git clone https://github.com/Venomous-pie/ai-account-hub.git
cd ai-account-hub
npm install
./ai-hub   # or: npm start
```

Install a `.desktop` launcher into `~/.local/share/applications` and `~/Desktop`:

```bash
./ai-hub --install
```

### Custom Data Directory

State, Chromium partitions, and managed auth profiles default to:

- **Windows**: `%APPDATA%\ai-account-hub`
- **Linux**: `~/.config/ai-account-hub`
- **macOS**: `~/Library/Application Support/ai-account-hub`

Override the path with a flag or environment variable:

```bash
./ai-hub --data-dir=/path/to/custom-data-dir
# or
AI_HUB_DATA_DIR=/path/to/custom-data-dir ./ai-hub
```

```powershell
$env:AI_HUB_DATA_DIR="C:\path\to\custom-data-dir"; npm start
```

---

## Keyboard Shortcuts

Shortcuts work globally inside the workspace, including while focused inside an AI chat view:

| Shortcut | Action |
| :--- | :--- |
| `Alt + N` | Rotate to the next unused (or least-used available) account for the active provider |
| `Alt + L` | Mark the current account on cooldown for the active provider and rotate immediately |
| `Alt + 1` | Switch workspace to Claude |
| `Alt + 2` | Switch workspace to ChatGPT |
| `Alt + 3` | Switch workspace to Gemini |
| `Alt + B` | Collapse or expand the sidebar |
| `F11` | Toggle fullscreen mode |

---

## Project Structure

```text
ai-account-hub/
├── ai-hub                    # Linux launcher script, sandbox check, and .desktop installer
├── package.json              # Project manifest and scripts
├── icon.png                  # Application icon
├── src/
│   ├── main.js               # Electron main process, LRU WebContentsView pool, IPC, webRequest hooks
│   ├── store.js              # Persistent state, rolling-window math, reset parser, rotation engine
│   ├── context-engine.js     # Projects, ephemeral session guard, tool-call recovery, smart context compiler
│   ├── browser-auth.js       # Out-of-band Firefox OAuth lifecycle manager and cookie polling
│   ├── firefox-importer.js   # profiles.ini parser, container mapper, WAL-safe SQLite importer
│   ├── preload-shell.js      # Context-isolated IPC bridge for the shell UI
│   ├── preload-ai.js         # Context-isolated preload for embedded AI views
│   └── ui/
│       ├── index.html        # Workspace shell layout and modals
│       ├── styles.css        # Dark theme and responsive viewport styling
│       └── renderer.js       # UI state rendering, usage matrix, onboarding flows
└── test/
    └── store.test.js         # Unit and integration tests (node:test)
```

---

## Testing

The test suite uses Node's built-in `node:test` runner:

```bash
npm test
```

---

## Contributing

Bug reports and feature ideas are welcome:

- [Report a bug](https://github.com/Venomous-pie/ai-account-hub/issues/new?template=bug_report.yml)
- [Request a feature](https://github.com/Venomous-pie/ai-account-hub/issues/new?template=feature_request.yml)

---

## License

Released under the [MIT License](https://opensource.org/licenses/MIT).

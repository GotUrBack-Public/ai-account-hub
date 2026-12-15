<div align="center">

# AI Account Hub

[![CI](https://github.com/Venomous-pie/ai-account-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/Venomous-pie/ai-account-hub/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Venomous-pie/ai-account-hub?label=Release&color=blue)](https://github.com/Venomous-pie/ai-account-hub/releases/latest)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Windows-18181b?style=flat-square)
![Electron](https://img.shields.io/badge/Electron-33-27272a?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-27272a?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-27272a?style=flat-square)

**Manage multiple Claude, ChatGPT, and Gemini accounts in one Electron workspace with 0ms warm-view switching, rolling-window usage tracking, and one-keystroke cooldown rotation.**

[Download](https://github.com/Venomous-pie/ai-account-hub/releases/latest) · [Report Bug](https://github.com/Venomous-pie/ai-account-hub/issues/new?template=bug_report.yml) · [Request Feature](https://github.com/Venomous-pie/ai-account-hub/issues/new?template=feature_request.yml)

</div>

---

## Table of Contents

- [Download](#download)
- [Features](#features)
- [Architecture](#architecture)
- [Getting Started](#getting-started)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [Project Structure](#project-structure)
- [Testing](#testing)
- [License](#license)

---

## Download

Prebuilt binaries are published on [GitHub Releases](https://github.com/Venomous-pie/ai-account-hub/releases/latest):

| Platform | Package | Notes |
| :--- | :--- | :--- |
| **Linux** | `.AppImage` / `.tar.gz` | Standalone bundle; supports Firefox WAL sync and `.desktop` integration |
| **Windows** | `.exe` (Portable) | Single-file executable; no installer required |

---

## Features

- **Per-Account Session Isolation with Shared SSO**: Each account runs in its own Chromium storage partition (`persist:acct_<id>`). Signing into Google once authenticates Gemini and enables one-click Google OAuth for Claude and ChatGPT within that slot while keeping accounts isolated.
- **Unified Multi-Provider Workspace**: Switch between Claude, ChatGPT, and Gemini in a fullscreen-first shell with collapsible navigation, per-provider active account memory, and optional synchronized switching.
- **Usage & Availability Matrix**: Side-by-side dashboard showing rolling-window message counts, scraped usage percentages, SSO badges, daily totals, and live cooldown countdowns with one-click cell navigation.
- **Smart Cooldown Rotation**: Tracks outgoing completions, HTTP `429` responses, and in-page limit banners against configurable rolling windows (`5h` Claude, `5h` ChatGPT, `24h` Gemini), rotating to the next available account on `Alt+N`.
- **Out-of-Band Firefox OAuth & WAL Cookie Bridge**: Intercepts embedded Google OAuth navigations before Chromium blocks them, delegates sign-in to a managed or user Firefox profile, and live-syncs SQLite WAL cookie state into the active Electron partition.
- **High-Throughput Onboarding**:
  - **Rapid Stream Mode**: Zero-form slot creation that launches authentication immediately, detects the signed-in email, and optionally advances to the next slot.
  - **Bulk Provisioning**: Parses newline-, comma-, or semicolon-delimited batches (`email@domain.com`, `Label <email@domain.com>`, or numbered lists) with deduplication and a guided sign-in queue.
  - **One-Click Firefox Sync**: Discovers native, Snap, and Flatpak Firefox profiles plus Multi-Account Containers (`containers.json`) and imports active sessions without re-entering credentials.

---

## Architecture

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

- **Composited `WebContentsView` LRU Pool**: Keeps up to 8 `(provider, account)` views warm in memory for instant switching without tearing down DOM or streaming state, evicting least-recently-used views cleanly while preserving partition storage.
- **Non-Locking SQLite WAL Sync**: Copies `cookies.sqlite` and `webappsstore.sqlite` with their `-wal` and `-shm` sidecars into a temporary directory before querying, normalizing timestamps, Mozilla `SameSite` constants, and `__Host-` / `__Secure-` attributes while stripping Cloudflare bot tokens (`cf_clearance`, `__cf_bm`).
- **Dual-Layer Telemetry**: Combines `session.webRequest.onCompleted` debounced completion tracking with a context-isolated preload observer (`preload-ai.js`) that parses relative durations and wall-clock reset times.
- **Three-Tier Rotation Scheduler**: `findNextAvailableAccount` prioritizes `fresh` (zero usage in window, circular round-robin), falls back to `least_used` (lowest count and oldest `lastUsedAt`), and surfaces the earliest cooldown expiration under `all_cooldown`.
- **SPA-Compatible Pre-Fill**: Populates login email fields via `HTMLInputElement.prototype.value` and synthetic `input`/`change` events so React and SPA forms register state updates reliably.

---

## Getting Started

### Prerequisites

- **OS**: Linux (X11 or Wayland) or Windows
- **Node.js**: v18.0 or newer
- **Python 3**: Standard library `sqlite3` module (used for WAL-safe Firefox SQLite extraction)
- **Firefox**: Optional, required only for Firefox profile sync and out-of-band Google OAuth

### Run from Source

```bash
git clone https://github.com/Venomous-pie/ai-account-hub.git
cd ai-account-hub
npm install
./ai-hub   # or: npm start
```

### Desktop Launcher Integration (Linux)

Generate and install a `.desktop` entry into `~/.local/share/applications` and `~/Desktop`:

```bash
./ai-hub --install
```

### Runtime Configuration

State, isolated Chromium partitions, and managed auth profiles default to `~/.config/ai-account-hub`. Override the directory via flag or environment variable:

```bash
./ai-hub --data-dir=/path/to/custom-data-dir
# or
AI_HUB_DATA_DIR=/path/to/custom-data-dir ./ai-hub
```

---

## Keyboard Shortcuts

Shortcuts work globally inside the workspace, including when focus is inside an embedded AI chat view:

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
├── src/
│   ├── main.js               # Electron main process, LRU WebContentsView pool, IPC, webRequest hooks
│   ├── store.js              # Persistent state, rolling-window math, reset parser, rotation engine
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

Run the `node:test` suite (covers bulk parsing, three-tier rotation, reset banner parsing, WAL SQLite normalization, Firefox profile/container discovery, and UI DOM ID contracts):

```bash
npm test
```

---

## License

Released under the [MIT License](https://opensource.org/licenses/MIT).

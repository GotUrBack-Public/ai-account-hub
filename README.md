# AI Account Hub

![Platform](https://img.shields.io/badge/platform-Linux-18181b?style=flat-square)
![Electron](https://img.shields.io/badge/Electron-33-27272a?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-27272a?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-27272a?style=flat-square)

A unified Linux desktop workspace for managing multiple isolated accounts across **Claude**, **ChatGPT**, and **Gemini**, featuring sub-millisecond warm-view switching, passive rolling-window usage telemetry, automatic rate-limit cooldown tracking, and an out-of-band Firefox OAuth synchronization bridge.

---

## Overview

Working across multiple accounts on web-based LLM platforms normally requires juggling separate browser profiles, manually tracking rolling rate-limit reset windows, and repeatedly signing in across providers. Embedding these platforms directly in an Electron shell introduces an additional hurdle: Google blocks interactive OAuth authentication inside embedded Chromium frameworks.

**AI Account Hub** solves both problems in a single native workspace:

- **Per-Account Session Isolation with Shared SSO**: Each account runs inside a dedicated Chromium storage partition (`persist:acct_<id>`). Signing into Google once authenticates Gemini immediately and enables one-click Google OAuth across Claude and ChatGPT within that slot, while keeping cookies and storage strictly isolated between accounts.
- **Deterministic Cooldown & Usage Rotation**: Passively tracks outgoing completions, HTTP `429` responses, and in-page limit banners against each platform's rolling limit window, rotating to the next unused account in a single keystroke (`Alt+N`).
- **Out-of-Band Firefox OAuth & WAL Cookie Bridge**: Intercepts embedded Google OAuth navigations before Chromium blocks them, delegates authentication to a user-selected or isolated Firefox profile, and live-syncs SQLite WAL cookie state back into the active Electron partition.

---

## System Architecture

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

### Engineering Highlights

- **Composited `WebContentsView` LRU Pool**: Built on Electron's modern `WebContentsView` API rather than deprecated `<webview>` tags. Up to 8 active `(provider, account)` views remain warm in memory (`0ms` switching without tearing down DOM or streaming state), while least-recently-used views are evicted cleanly without losing persistent session storage.
- **Non-Locking SQLite WAL Synchronization**: When syncing sessions from a running Firefox instance, the importer copies `cookies.sqlite` and `webappsstore.sqlite` alongside their `-wal` and `-shm` write-ahead log sidecars into an ephemeral directory before querying. SQLite replays uncommitted WAL frames automatically without contending for file locks on the live browser. Cookie metadata is normalized across Unix second/millisecond timestamps, Mozilla `nsICookie` `SameSite` constants, and `__Host-` / `__Secure-` attribute invariants while stripping Cloudflare bot-challenge tokens (`cf_clearance`, `__cf_bm`).
- **Firefox Profile & Multi-Account Container Discovery**: Parses `profiles.ini` across native (`~/.mozilla/firefox`), Snap, and Flatpak installations (supporting both relative and external paths), detects running instances via Linux X11 lock symlinks (`127.0.1.1:+<PID>`), and unpacks Firefox Multi-Account Containers (`containers.json` / `originAttributes` `userContextId`) into discrete hub accounts.
- **Dual-Layer Usage & Rate-Limit Telemetry**:
  - *Network Layer*: Monitors provider completion endpoints (`claude.ai` conversation completions, `chatgpt.com` backend conversation streams, and `gemini.google.com` `StreamGenerate` RPCs) via `session.webRequest.onCompleted` with 1.5-second debouncing to record message timestamps and flag HTTP `429` responses.
  - *DOM Layer*: A context-isolated preload observer (`preload-ai.js`) extracts percentage meters and natural-language rate-limit banners, parsing both relative durations (e.g., `"in 2 hours 30 minutes"`) and wall-clock reset times (e.g., `"resets at 4:15 PM"`) into exact expiration timestamps.
- **Three-Tier Rotation Scheduler**: `findNextAvailableAccount` evaluates accounts against each provider's configurable rolling window (`5h` Claude, `5h` ChatGPT, `24h` Gemini by default):
  1. **Tier 1 (`fresh`)**: Circular round-robin selection of accounts with zero usage inside the active provider's rolling window.
  2. **Tier 2 (`least_used`)**: Fallback to non-cooldown accounts ordered by lowest rolling-window message count and oldest `lastUsedAt` timestamp.
  3. **Tier 3 (`all_cooldown`)**: Computes and surfaces the earliest cooldown expiration across the pool when all accounts are exhausted.
- **Framework-Compatible Login Pre-Fill**: Bulk-imported accounts pre-populate email fields on Google, Anthropic, and OpenAI login screens by invoking the native `HTMLInputElement.prototype.value` setter and dispatching synthetic `input`/`change` events so controlled React/SPA forms register state updates reliably.

---

## Core Capabilities

- **Unified Multi-Provider Viewport**: Switch between Claude, ChatGPT, and Gemini in a fullscreen-first workspace with collapsible navigation and dedicated per-provider active account memory (or optional synchronized switching).
- **Usage & Availability Matrix**: Side-by-side dashboard displaying rolling-window message counts, scraped usage percentages, SSO authentication badges, daily message totals, and live cooldown countdowns across every account and provider, with one-click cell navigation.
- **High-Throughput Account Onboarding**:
  - **Rapid Stream Mode**: Zero-form account creation that launches authentication immediately, auto-detects the signed-in email address to label the slot, and optionally auto-advances to a fresh slot upon sign-in.
  - **Bulk Provisioning**: Parses newline-, comma-, or semicolon-delimited batches (`email@domain.com`, `Label <email@domain.com>`, or numbered lists) with automatic deduplication and an optional guided sign-in queue.
  - **One-Click Firefox Sync**: Links existing Firefox profiles or imports authenticated sessions and Multi-Account Containers directly without re-entering credentials.

---

## Getting Started

### Prerequisites

- **OS**: Linux (X11 or Wayland)
- **Node.js**: v18.0 or newer
- **Python 3**: Standard library `sqlite3` module (pre-installed on standard Linux distributions; used for WAL-safe Firefox SQLite extraction)
- **Firefox**: Optional, required only for Firefox profile synchronization and out-of-band Google OAuth sign-in

### Installation

```bash
git clone https://github.com/Venomous-pie/ai-account-hub.git
cd ai-account-hub
npm install
./ai-hub
```

You can also start the application via npm:

```bash
npm start
```

### Desktop Launcher Integration

To generate and install a `.desktop` entry into `~/.local/share/applications` and `~/Desktop` pointing to your local clone path:

```bash
./ai-hub --install
```

### Runtime Configuration

By default, application state, isolated Chromium partitions, and managed auth helper profiles are stored under `~/.config/ai-account-hub`. You can override the data directory via CLI flag or environment variable:

```bash
./ai-hub --data-dir=/path/to/custom-data-dir
# or
AI_HUB_DATA_DIR=/path/to/custom-data-dir ./ai-hub
```

---

## Keyboard Shortcuts

Shortcuts work globally inside the workspace, including while focus is inside an embedded AI chat view:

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
├── ai-hub                    # Launcher script, sandbox capability check, and .desktop installer
├── package.json              # Project manifest and scripts
├── src/
│   ├── main.js               # Electron main process, LRU WebContentsView pool, IPC, and webRequest hooks
│   ├── store.js              # Persistent state, rolling-window usage math, reset-time parser, rotation engine
│   ├── browser-auth.js       # Out-of-band Firefox OAuth lifecycle manager and live cookie polling
│   ├── firefox-importer.js   # profiles.ini parser, container mapper, and WAL-safe SQLite cookie importer
│   ├── preload-shell.js      # Context-isolated IPC bridge for the workspace shell UI
│   ├── preload-ai.js         # Context-isolated preload for embedded AI views (autofill, email & limit detection)
│   └── ui/
│       ├── index.html        # Workspace shell layout and modal views
│       ├── styles.css        # Obsidian dark theme and responsive viewport styling
│       └── renderer.js       # Reactive UI state rendering, usage matrix, and onboarding workflows
└── test/
    └── store.test.js         # Unit and integration tests (node:test)
```

---

## Testing

The test suite uses Node's built-in `node:test` runner with zero external test dependencies, covering bulk input parsing, three-tier rolling-window rotation, natural-language reset banner parsing, WAL-mode SQLite cookie normalization, `profiles.ini` and Multi-Account Container discovery, and DOM ID contract verification between `renderer.js` and `index.html`:

```bash
npm test
```

---

## License

Released under the [MIT License](https://opensource.org/licenses/MIT).

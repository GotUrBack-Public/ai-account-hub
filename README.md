<div align="center">

# AI Account Hub

<p align="center">
  <img src="icon.png" width="96" height="96" alt="AI Account Hub">
</p>

### Stop juggling browser profiles for Claude, ChatGPT, and Gemini. Switch accounts in one keystroke.

[![CI](https://github.com/hubforge-labs/ai-account-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/hubforge-labs/ai-account-hub/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/hubforge-labs/ai-account-hub?color=blue&label=Release)](https://github.com/hubforge-labs/ai-account-hub/releases/latest)
[![Electron 33](https://img.shields.io/badge/Electron-33-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![Node.js 18+](https://img.shields.io/badge/Node.js-18+-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Windows-lightgrey)](https://github.com/hubforge-labs/ai-account-hub)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)

**One desktop shell for all your AI accounts.** AI Account Hub isolates each account in its own Chromium partition, tracks rolling rate-limit windows passively, and rotates to your next fresh account with `Ctrl+Tab`.

[Download](https://github.com/hubforge-labs/ai-account-hub/releases/latest) · [Report Bug](https://github.com/hubforge-labs/ai-account-hub/issues/new?template=bug_report.yml) · [Request Feature](https://github.com/hubforge-labs/ai-account-hub/issues/new?template=feature_request.yml)

<a href="https://github.com/hubforge-labs/ai-account-hub/stargazers">
  <img src="https://img.shields.io/github/stars/hubforge-labs/ai-account-hub?style=for-the-badge&logo=github&color=E3B341&label=Star%20Repo" alt="Star on GitHub" />
</a>

</div>

---

## Table of Contents

- [Download](#download)
- [Features](#features)
- [How It Works](#how-it-works)
- [Installation Guide](#installation-guide)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [Contributing](#contributing)
- [License](#license)

---

## Download

Grab the latest prebuilt binary from [GitHub Releases](https://github.com/hubforge-labs/ai-account-hub/releases/latest) (all release assets are verified in `SHA256SUMS.txt`):

| Platform | Package | Notes |
| :--- | :--- | :--- |
| **Linux** | `.AppImage` / `.tar.gz` | Standalone bundle; supports Firefox WAL sync and `.desktop` integration |
| **Windows** | `.exe` (Installer / Portable) | NSIS installer with Desktop/Start Menu shortcuts, or standalone portable executable |

---

## Features

- **Isolated accounts with Google SSO:** Each slot uses its own Chromium partition (`persist:acct_<id>`). Sign in to Google once per slot for Gemini and Google OAuth on Claude and ChatGPT.
- **Warm view switching:** Keeps up to 8 `(provider, account)` views loaded in memory so switching accounts does not reload active chats.
- **Cooldown rotation:** Tracks completion requests, HTTP `429` responses, and limit banners (`5h` Claude, `5h` ChatGPT, `24h` Gemini). Press `Ctrl+Tab` for the next available account, `Ctrl+Shift+Tab` for the previous one, or `Alt+L` to rest the current account and rotate.
- **Shared context & Projects:** Saves prompts, replies, code artifacts, uploaded files, and interrupted tool-call scripts across Claude, ChatGPT, and Gemini. Organize workspaces in the **Projects** tab and inject relevance-scored file deltas when switching.
- **External browser sign-in & import:** Completes Google OAuth in your installed browser (Chrome, Edge, Brave, Vivaldi, Chromium, or Firefox), imports cookies back into Electron, and supports importing Firefox profiles and Multi-Account Containers (`containers.json`).
- **Bulk onboarding:** Paste email lists (`email@domain.com`, `Label <email@domain.com>`) with deduplication, automatic login email pre-fill, and a guided sign-in queue.

---

## How It Works

```mermaid
flowchart LR
  subgraph Shell["Electron Main & Shell UI"]
    UI["Renderer UI (index.html / renderer.js)"]
    Store["AccountStore (state.json)"]
    Ctx["ContextEngine (Projects & Deltas)"]
    Pool["LRU WebContentsView Pool (Max 8 Views)"]
    Net["webRequest Telemetry & OAuth Hook"]
  end

  subgraph Partitions["Isolated Partitions"]
    P1["persist:acct_1"]
    P2["persist:acct_N"]
  end

  subgraph BrowserAuth["External Browser Auth & Cookie Sync"]
    BR["Chrome / Edge / Brave / Vivaldi / Firefox"]
    DB["Browser SQLite Cookies (-wal / -shm)"]
  end

  UI <-->|"IPC"| Store
  UI <-->|"IPC"| Ctx
  Store --> Pool
  Pool --> P1
  Pool --> P2
  Net -->|"2xx / 429"| Store
  P1 & P2 -->|"DOM Usage & Reset Parser"| Store
  P1 & P2 -->|"Artifacts & Tool Calls"| Ctx
  Net -->|"accounts.google.com"| BR
  BR --> DB
  DB -->|"Cookie Sync"| P1 & P2
```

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
- **Web browser** (optional): Chrome, Edge, Brave, Vivaldi, Chromium, or Firefox for external Google sign-in (Firefox is also supported for importing saved profiles and containers)

### Run from Source

#### Windows

```powershell
git clone https://github.com/hubforge-labs/ai-account-hub.git
cd ai-account-hub
npm install
npm start
```

#### Linux

```bash
git clone https://github.com/hubforge-labs/ai-account-hub.git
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
| `Ctrl + Tab` | Switch to the next unused or least-used available account for the active provider |
| `Ctrl + Shift + Tab` | Switch to the previous account for the active provider |
| `Alt + L` | Mark the current account on cooldown for the active provider and switch to the next one |
| `Alt + 1` | Switch workspace to Claude |
| `Alt + 2` | Switch workspace to ChatGPT |
| `Alt + 3` | Switch workspace to Gemini |
| `Alt + B` | Collapse or expand the sidebar |
| `F11` | Toggle fullscreen mode |

---

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for setup instructions, project layout, test commands, and how to open a Pull Request.

---

## License

Copyright (C) 2026 Claire Jem Dedicatoria and Jerald Huerte

Licensed under the [GNU General Public License v3.0](LICENSE) (`GPL-3.0-only`).

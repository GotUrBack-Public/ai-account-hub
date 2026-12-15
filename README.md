# AI Account Hub (Claude · ChatGPT · Gemini)

Fullscreen Linux desktop app to use **Claude**, **ChatGPT**, and **Gemini** in one place with **unlimited isolated accounts**, **live per-account usage & cooldown tracking**, **1-click account switching**, **smart Next-Unused rotation**, and **zero-repetition account onboarding**.

## Quick Start

Requirements: Linux, **Node.js 18+**, **Python 3** (standard `sqlite3` module), and **Firefox** (optional, for profile import & Google OAuth sign-in).

```bash
git clone https://github.com/Venomous-pie/ai-account-hub.git
cd ai-account-hub
npm install
./ai-hub
```

To install a desktop launcher into your Linux Applications menu and Desktop:

```bash
./ai-hub --install
```

## Key Features

- **Full-Screen Launch**: Opens full screen immediately (`F11` or top-right `⛶` toggles fullscreen; `Alt+B` collapses the sidebar for maximum chat space).
- **Claude, ChatGPT & Gemini in Sidebar**: Click any AI to use it directly inside the app; click any account to switch instantaneously (`0ms` warm view pool).
- **Usage & Cooldowns Per Account**:
  - Automatically counts messages sent in each AI's rolling limit window (`5h` Claude, `5h`/`3h` ChatGPT, `24h` Gemini — customizable under **⚙️ Limits**).
  - Passively detects usage `%` meters, HTTP `429` responses, and rate-limit reset banners on screen.
  - Click **📊 Usage** to view the full side-by-side matrix across all accounts and all 3 AIs.
- **1-Click Smart Next-Unused Switch (`Alt+N`)**:
  - **⚡ Next Unused Account** automatically jumps to the next account you haven't used yet during the active AI's limit duration.
  - **🚫 Limit Hit → Switch Next (`Alt+L`)** marks the current account on cooldown for the remainder of the AI's limit window and switches immediately to the next unused account.
- **Zero-Repetition Multi-Account Onboarding**:
  1. **1 Google Login = All 3 AIs**: Every account slot shares an isolated browser session across Claude, ChatGPT, and Gemini (while tracking usage & cooldowns separately per AI). Sign into Google **once** → Gemini is immediately signed in, and Claude & ChatGPT sign in with **1 click** on *"Continue with Google"*.
  2. **⚡ Rapid Add**: Zero forms to fill out — opens a fresh session immediately, auto-detects your email address to name the account automatically, and lets you chain accounts back-to-back (with optional *Auto-next on sign-in*).
  3. **📋 Bulk Paste**: Paste 10, 50, or 100+ emails at once to create all accounts immediately; automatically pre-fills each account's email address on Google, Claude, and OpenAI login screens.
  4. **🦊 Firefox Import**: Scans local Firefox profiles & Multi-Account Containers in 1 click and imports already-signed-in sessions without logging in again.

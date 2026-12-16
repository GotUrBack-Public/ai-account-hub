# Contributing to AI Account Hub

Welcome! Thank you for taking the time to help with this project.

This project is **open to everyone**: first-time contributors, students, experienced developers, and people who want to help with docs, testing, or screenshots. Whether this is your 100th pull request or your very first one, you are welcome here.

---

## New to Open Source?

If you have never used Git or GitHub before, here is the basic flow:

1. Click **Fork** at the top-right of [this repository](https://github.com/Venomous-pie/ai-account-hub) to make your own copy.
2. Clone your fork to your computer with `git clone`.
3. Create a new branch for your change (`git checkout -b my-fix`).
4. Make your change, test it, and commit (`git commit -m "Fix ..."`).
5. Push your branch (`git push origin my-fix`) and open a **Pull Request** on GitHub.

If you prefer to watch instead of read:
- **Video Walkthrough:** [How to contribute on GitHub (YouTube)](https://youtu.be/WldXhauP024?si=9u5wErqvnz9ZZRAv)

---

## Quick Contribution Steps

1. **Pick or open an issue:** Check the [open issues](https://github.com/Venomous-pie/ai-account-hub/issues) and leave a comment on the one you want to work on so two people do not do the same task.
2. **Fork and clone:** Fork the repo and clone your copy locally.
3. **Create a branch:** Make a short, clear branch name (for example, `fix-tray-icon` or `docs-add-screenshots`).
4. **Make your change:** Keep each pull request focused on one fix, feature, or doc update.
5. **Run the checks:** Make sure `npm test` passes before you push.
6. **Open a Pull Request:** Push your branch and open a PR using the template.

---

## 1. Project Layout

Here is where the main files live so you can find what you need quickly:

```text
ai-account-hub/
├── ai-hub                    # Linux launcher script and .desktop installer
├── package.json              # Scripts, dependencies, and electron-builder config
├── icon.png                  # App icon
├── src/
│   ├── main.js               # Electron main window, view pool, IPC, request hooks
│   ├── store.js              # Account list, rolling-window counts, cooldown rotation
│   ├── context-engine.js     # Cross-AI shared context and project state
│   ├── browser-auth.js       # External browser OAuth sign-in helper
│   ├── browsers.js           # Browser discovery helpers
│   ├── linux-browsers.js     # Linux browser path and profile helpers
│   ├── chromium-cookies.js   # Chromium cookie sync helpers
│   ├── firefox-importer.js   # Firefox profiles.ini reader and WAL SQLite cookie sync
│   ├── preload-shell.js      # Safe IPC bridge for the app shell
│   ├── preload-ai.js         # Preload script inside Claude, ChatGPT, and Gemini views
│   └── ui/
│       ├── index.html        # App layout and modals
│       ├── styles.css        # App styles
│       └── renderer.js       # UI rendering and button handlers
└── test/
    └── store.test.js         # Unit and contract tests (node:test)
```

---

## 2. How to Run the App Locally

### What you need

- **Node.js** v18 or newer ([nodejs.org](https://nodejs.org/))
- **Git**

### Setup

```bash
git clone https://github.com/YOUR_USERNAME/ai-account-hub.git
cd ai-account-hub
npm install
npm start
```

### Common issues when starting

- **Running inside VS Code or another Electron IDE terminal (Windows):** If `npm start` fails with `Cannot read properties of undefined (reading 'setPath')`, clear `ELECTRON_RUN_AS_NODE` first:

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
npm start
```

- **Linux launcher:** You can also run `./ai-hub` directly on Linux.

---

## 3. Rules for Editing Code and Tests

> **Tests and UI ID checks run automatically on every Pull Request.** The CI workflow checks both Ubuntu and Windows.

1. **Keep `index.html` and `renderer.js` IDs in sync:** Every `document.getElementById('...')` call in `src/ui/renderer.js` must match an `id="..."` in `src/ui/index.html`. The test suite checks this automatically.
2. **Keep code cross-platform:** Do not hardcode Linux-only paths like `/usr/bin/...` or `~/.config/...` without handling Windows (`win32`) and macOS (`darwin`).
3. **Add or update tests when changing logic:** Put tests in `test/store.test.js` using Node's built-in `node:test` and `node:assert/strict`.

---

## 4. How to Run Checks Before Submitting

Run these commands from the project root before opening a Pull Request:

1. **Run unit tests:**

```bash
npm test
```

2. **Check JavaScript syntax:**

```bash
node -e "const fs=require('fs'),cp=require('child_process');for(const dir of['src','src/ui']){for(const f of fs.readdirSync(dir).filter(x=>x.endsWith('.js'))){cp.execFileSync(process.execPath,['--check',dir+'/'+f],{stdio:'inherit'})}}"
```

3. **Build an installer (optional, if you changed packaging or icons):**

```bash
npm run dist:win     # Windows installer and portable .exe in dist/
npm run dist:linux   # Linux AppImage and tar.gz in dist/
npm run dist:mac     # macOS dmg in dist/
```

4. **Do not worry about making everything perfect on the first try.** Working code or helpful docs are welcome, and we can clean up details together during review.

---

## 5. What a Good Pull Request Title Looks Like

Keep your PR title short and clear so reviewers know what changed right away.

### Good PR Title Examples

- `Fix Windows Firefox profile path lookup`
- `Add unit test for cooldown reset parser`
- `Docs: Add screenshots to README`
- `Fix typo in CONTRIBUTING.md`

### Less Helpful PR Titles (Try to Avoid)

- `Update file`
- `My first PR`
- `Fixed bug`

**Tip:** Write `Closes #<issue-number>` (for example, `Closes #12`) in your PR description so GitHub links and closes the issue when your PR is merged.

---

## 6. Where to Ask for Help

Stuck on a git command, unsure which file to edit, or confused by a test failure? **Please ask!**

- **On an Issue:** Leave a comment directly on the issue you are working on.
- **On a Pull Request:** Comment on your open PR if you get stuck.
- **General Questions:** Open a new [Issue](https://github.com/Venomous-pie/ai-account-hub/issues), [Report a bug](https://github.com/Venomous-pie/ai-account-hub/issues/new?template=bug_report.yml), or [Request a feature](https://github.com/Venomous-pie/ai-account-hub/issues/new?template=feature_request.yml).

Basic questions are always fine. Everyone starts somewhere, and we are happy to help you through your first contribution.


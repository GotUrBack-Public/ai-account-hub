# Advanced setup

This page is for Linux users and developers.

On Windows and just want to use the app? Follow the [simple steps](../README.md#how-to-install) instead.

## Ready-made downloads

Get them from the [latest release](https://github.com/hubforge-labs/ai-account-hub/releases/latest). You don't need Node.js, npm or Python for these.

### Windows

- **Installer:** run `AI Account Hub Setup <version>.exe`. It adds the app to your Start menu and Desktop.
- **Portable:** run `AI Account Hub <version>.exe`. Nothing gets installed.

### Linux

**AppImage:**

```bash
chmod +x <package>.AppImage
./<package>.AppImage
```

**Archive (`.tar.gz`):**

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
tar -xzf <package>.tar.gz
cd <extracted-dir>
./ai-hub
```

## Run from the source code

You need [Node.js](https://nodejs.org/) 18 or newer, and Git.

### Windows

```powershell
git clone https://github.com/hubforge-labs/ai-account-hub.git
cd ai-account-hub
npm install
npm start
```

### Linux

```bash
git clone https://github.com/hubforge-labs/ai-account-hub.git
cd ai-account-hub
npm install
./ai-hub   # or: npm start
```

To add the app to your applications menu and Desktop:

```bash
./ai-hub --install
```

## Google sign-in

Google sign-in opens in a browser you already have: Chrome, Edge, Brave, Vivaldi, Chromium or Firefox. With Firefox, you can also copy logins from your saved profiles and containers.

## Where your data is saved

| System | Folder |
| :--- | :--- |
| Windows | `%APPDATA%\ai-account-hub` |
| Linux | `~/.config/ai-account-hub` |
| macOS | `~/Library/Application Support/ai-account-hub` |

To use a different folder:

```bash
./ai-hub --data-dir=/path/to/folder
# or
AI_HUB_DATA_DIR=/path/to/folder ./ai-hub
```

```powershell
$env:AI_HUB_DATA_DIR="C:\path\to\folder"; npm start
```

# FreeLLMAPI Setup Guide — Windows 11

> **Platform:** Windows 11 Pro (64-bit)  
> **Application:** FreeLLMAPI Desktop  
> **Installation method:** Microsoft Store or official GitHub Releases  
> **Architecture:** x64

## 1. Overview

FreeLLMAPI is a local AI API gateway that provides a unified interface for managing multiple AI model providers, API credentials, model configurations, and request routing.

Instead of configuring each provider independently in every application, FreeLLMAPI provides a centralized management dashboard and a unified API interface.

### Main capabilities

- Manage multiple AI providers.
- Store provider API credentials.
- Configure and manage available models.
- Configure fallback chains and routing.
- Generate unified API keys.
- Monitor API requests and usage.
- Run the gateway locally on Windows.
- Store application data locally.

### Architecture

```text
                Windows 11
                     |
                     v
              FreeLLMAPI Desktop
                     |
          +----------+----------+
          |                     |
          v                     v
     Local Dashboard       API Gateway
          |                     |
          |                     v
          |              Model Routing
          |                     |
          |          +----------+----------+
          |          |          |          |
          |          v          v          v
          |       Provider A Provider B Provider C
          |          |          |          |
          +----------+----------+----------+
                     |
                     v
               API Responses
```

---

## 2. System Requirements

### Required

| Component | Requirement |
|---|---|
| Operating system | Windows 11 |
| Architecture | x64 |
| Internet connection | Required for provider access |
| Storage | Sufficient space for the application and its local database |
| Memory | Depends on the number of active services and workloads |

### Optional

- Git
- Node.js
- Docker Desktop

These are not required when installing the prebuilt desktop application. They are relevant only for alternative deployment or development workflows.

---

## 3. Installation

There are two recommended installation methods.

### Method A — Microsoft Store (Recommended)

The Microsoft Store version is signed and receives updates through the Store.

1. Open Microsoft Store.
2. Search for **FreeLLMAPI**.
3. Verify that the application listing points to the official project.
4. Select **Install**.
5. Wait for installation to finish.
6. Launch FreeLLMAPI from the Start menu.

Official Store listing:

https://apps.microsoft.com/

### Method B — GitHub Releases

Use this method if the Microsoft Store is unavailable.

1. Open the official FreeLLMAPI GitHub repository.
2. Navigate to **Releases**.
3. Open the latest stable release.
4. Download the Windows installer:

   `FreeLLMAPI-Setup-<version>.exe`

Alternatively, download the portable package:

   `FreeLLMAPI-<version>-win.zip`

5. Verify the downloaded file's SHA-256 checksum.
6. Run the installer or extract the portable package.
7. Launch FreeLLMAPI.

Official repository:

https://github.com/tashfeenahmed/freellmapi

Official releases:

https://github.com/tashfeenahmed/freellmapi/releases

### 3.1 Verify the installer

Open PowerShell in the directory containing the downloaded installer.

Run:

```powershell
Get-FileHash .\FreeLLMAPI-Setup-<version>.exe -Algorithm SHA256
```

Compare the resulting hash against the SHA-256 checksum published on the corresponding GitHub release.

Do not run the installer if the hashes do not match.

### 3.2 Windows SmartScreen and Defender

GitHub-distributed Windows builds may trigger Windows security warnings because they are not currently code-signed.

Possible warnings include:

- Microsoft Defender SmartScreen.
- Microsoft Defender Smart App Control.
- Microsoft Defender Antivirus detections.

Always verify the SHA-256 checksum before considering any action on a warning.

If SmartScreen displays its warning after verification:

1. Select **More info**.
2. Review the application details.
3. Select **Run anyway** if you have independently verified the download and accept the risk.

If Smart App Control blocks the application, use the Microsoft Store version or an alternative supported deployment. Do not disable system-wide security protections simply to install the application.

Official security documentation:

https://github.com/tashfeenahmed/freellmapi/blob/main/docs/en/install/04-windows-warnings.md

---

## 4. Initial Application Setup

After installation:

1. Launch FreeLLMAPI.
2. Allow the application to initialize.
3. Locate its system tray icon.
4. Open the dashboard using **Open Dashboard**.
5. Verify that the dashboard loads successfully.

The desktop application uses a local account automatically. You do not need to create a separate dashboard username or password.

### Dashboard address

The current documented default port is `3001`.

```text
http://127.0.0.1:3001
```

The actual address may differ if the application has a customized port. Use **Open Dashboard** from the tray menu to open the correct address.

### System tray

FreeLLMAPI runs as a desktop application with a system tray interface.

The tray menu provides access to application controls, request statistics, dashboard access, and API key management.

---

## 5. Configure AI Providers

Provider configuration is the first major setup task after installation.

### 5.1 Open the Keys page

1. Open the FreeLLMAPI dashboard.
2. Navigate to **Keys**.
3. Locate the supported provider list.
4. Select the provider you want to configure.

### 5.2 Add provider credentials

For each provider:

1. Obtain an API key from the provider's official platform.
2. Select the corresponding provider in FreeLLMAPI.
3. Enter the API credential.
4. Save the configuration.
5. Test the provider if the interface provides a connectivity or validation action.

Repeat the process for every provider you intend to use.

### 5.3 Provider configuration checklist

- [ ] Provider selected.
- [ ] API credential entered.
- [ ] Credential saved.
- [ ] Provider connectivity verified.
- [ ] At least one supported model available.

**Security:** Provider credentials should remain inside FreeLLMAPI's protected local storage. Never commit them to source control or place them in public documentation.

---

## 6. Model Management

FreeLLMAPI provides model management and routing capabilities.

After configuring providers, review the available model catalog.

Depending on the provider and current catalog:

1. Review available models.
2. Identify the models you want to enable.
3. Configure model availability.
4. Review model capabilities.
5. Confirm that the selected models are supported by their upstream providers.

Model availability and provider quotas can change. Consult the current catalog rather than relying on hardcoded model lists.

Model catalog:

https://freellmapi.co/models

---

## 7. Fallback Chain and Routing

FreeLLMAPI can route requests through configured models and fallback chains.

The fallback configuration determines which enabled models can be selected when handling requests.

### Recommended initial configuration

1. Open the **Fallback** or **Fallback Chain** page.
2. Review the available chains.
3. Select the chain you intend to use.
4. Enable the models you want included.
5. Arrange their priority according to your requirements.
6. Save the configuration.
7. Verify that the active chain contains enabled models.

### Routing considerations

When choosing models, consider:

- Availability.
- Context-window requirements.
- Tool-calling support.
- Response quality.
- Provider rate limits.
- Request quotas.
- Latency.

An empty active fallback chain can cause requests to fail even when models exist in the catalog. Ensure that the active chain has enabled models.

---

## 8. Unified API Key Management

The unified API key allows compatible clients to authenticate with FreeLLMAPI instead of using individual provider credentials.

### 8.1 Obtain the unified API key

There are two documented ways to access it:

**Option A — System tray**

1. Open the FreeLLMAPI system tray menu.
2. Select **Copy Key**.

**Option B — Dashboard**

1. Open the dashboard.
2. Navigate to the Keys page.
3. Locate the unified API key in the page header.
4. Copy the key.

### 8.2 Key security

- Never publish the unified API key.
- Do not commit it to Git repositories.
- Avoid sharing it through screenshots.
- Store it in a secure credential manager.
- Revoke or replace it if exposed.

The unified API key is a gateway credential. It is not the same as an individual provider API key.

---

## 9. Local Data and Configuration

The FreeLLMAPI desktop application stores its configuration and data locally.

### Windows data directory

```text
%APPDATA%\FreeLLMAPI\
```

Typical expanded path:

```text
C:\Users\<username>\AppData\Roaming\FreeLLMAPI\
```

You can open this directory using PowerShell:

```powershell
explorer "$env:APPDATA\FreeLLMAPI"
```

### Important files and directories

| File or directory | Purpose |
|---|---|
| `freeapi.db` | Local database containing keys, models, and settings |
| `config.json` | Application window, theme, port, and LAN preferences |
| `logs\freeapi.log` | Application logs |

Provider credentials are encrypted at rest in the desktop application's database.

**Important:** Do not manually edit the database. Use the dashboard to manage application settings and credentials.

### Backup

Before reinstalling Windows, migrating machines, or performing major maintenance:

1. Quit FreeLLMAPI.
2. Open the application data directory.
3. Back up `freeapi.db`.
4. Back up `config.json`.
5. Store the backup securely.

Treat the backup as sensitive because it contains application configuration and protected credential data.

---

## 10. Application Updates

### Microsoft Store installation

The Microsoft Store handles application updates.

1. Open Microsoft Store.
2. Navigate to Library.
3. Check for updates.
4. Update FreeLLMAPI when available.

### GitHub installer installation

For the installed `.exe` version:

1. Open the system tray menu.
2. Select **Check for updates**.
3. Wait for the update download.
4. Restart or quit the application when prompted to complete the update.

The application creates a pre-update database backup before installing an update.

### Portable ZIP installation

Portable ZIP releases are updated by downloading the newer release and replacing the application files according to the project's update instructions.

Back up application data before major updates.

---

## 11. Logs and Diagnostics

The desktop application writes logs to:

```text
%APPDATA%\FreeLLMAPI\logs\freeapi.log
```

You can also open the logs folder from the system tray:

1. Right-click the FreeLLMAPI tray icon.
2. Select **Open Logs Folder**.
3. Open `freeapi.log` in a text editor.

### Basic diagnostics

Check whether the dashboard is accessible:

```powershell
Test-NetConnection 127.0.0.1 -Port 3001
```

Check whether a process is listening on the default port:

```powershell
Get-NetTCPConnection -LocalPort 3001 -State Listen
```

If the application uses a different configured port, replace `3001` with that port.

Review the application logs for startup errors, provider failures, and connection issues.

---

## 12. Troubleshooting

### 12.1 Application does not launch

Possible causes:

- Incomplete installation.
- Windows security restrictions.
- Missing or corrupted application files.
- Antivirus quarantine.

Recommended actions:

1. Verify the download checksum.
2. Review Windows Security Protection History.
3. Check the application logs if available.
4. Reinstall using a verified official release or the Microsoft Store.

### 12.2 Dashboard is inaccessible

Possible causes:

- FreeLLMAPI is not running.
- The application is still initializing.
- The configured port differs from the expected port.
- Another process is using the port.

Recommended actions:

1. Check the system tray.
2. Restart FreeLLMAPI.
3. Open the dashboard from the tray menu.
4. Check the actual configured port.
5. Inspect the application logs.

### 12.3 Provider authentication fails

Possible causes:

- Invalid API key.
- Revoked credentials.
- Provider account restrictions.
- Provider service outage.

Recommended actions:

1. Verify the provider credential.
2. Check the provider's official dashboard.
3. Confirm account access and quota.
4. Update the credential in FreeLLMAPI.
5. Test the provider again.

### 12.4 Model requests fail

Possible causes:

- Model disabled.
- Model unavailable from the upstream provider.
- Empty active fallback chain.
- Provider quota exceeded.
- Unsupported model capability.

Recommended actions:

1. Review the model configuration.
2. Check the active fallback chain.
3. Confirm that the selected model is enabled.
4. Review provider availability.
5. Inspect the FreeLLMAPI logs.

### 12.5 Windows Defender warning

Do not immediately restore or allow a quarantined file.

1. Verify the SHA-256 checksum.
2. Confirm that the file came from the official release.
3. Review the official Windows security documentation.
4. If the file is not verified, delete it.

---

## 13. Uninstallation

To uninstall the desktop application:

1. Open the system tray menu.
2. Select **Quit FreeLLMAPI**.
3. If enabled, turn off **Start at login**.
4. Open Windows Settings.
5. Navigate to **Apps → Installed apps**.
6. Locate FreeLLMAPI.
7. Select **Uninstall**.

### Important data retention note

Uninstalling the application does not automatically delete its application data directory.

The following directory may remain:

```text
%APPDATA%\FreeLLMAPI\
```

Only delete it if you intentionally want to remove the local database, settings, and application logs.

Back up the directory first if you may need the data later.

---

## 14. Final Setup Checklist

### Installation

- [ ] Windows 11 compatibility verified.
- [ ] FreeLLMAPI downloaded from an official source.
- [ ] Installer checksum verified when using GitHub Releases.
- [ ] Application installed successfully.
- [ ] Application launched successfully.
- [ ] System tray icon available.
- [ ] Dashboard accessible.

### Configuration

- [ ] Provider credentials configured.
- [ ] Provider connectivity tested.
- [ ] Models reviewed and configured.
- [ ] Fallback chain configured.
- [ ] Unified API key obtained.
- [ ] Local application data directory identified.

### Maintenance and security

- [ ] Application update method understood.
- [ ] Backup procedure understood.
- [ ] Log directory identified.
- [ ] API credentials stored securely.
- [ ] Windows security warnings understood.

---

## 15. Linux Installation Reference

This document covers Windows 11 only.

For Fedora, Ubuntu, Debian, and other Linux-based distributions, use the official FreeLLMAPI repository and its installation documentation.

- **Official repository:** https://github.com/tashfeenahmed/freellmapi
- **Installation documentation:** https://github.com/emmgmm/FreeLLMAPI/blob/main/docs/en/install/01-install.md

Always consult the latest official instructions because installation procedures, release assets, and supported platforms can change.

---

## 16. Official References

| Resource | Link |
|---|---|
| Official GitHub repository | https://github.com/tashfeenahmed/freellmapi |
| GitHub Releases | https://github.com/tashfeenahmed/freellmapi/releases |
| Installation documentation | https://github.com/emmgmm/FreeLLMAPI/blob/main/docs/en/install/01-install.md |
| Windows security guidance | https://github.com/tashfeenahmed/freellmapi/blob/main/docs/en/install/04-windows-warnings.md |
| Troubleshooting | https://github.com/tashfeenahmed/freellmapi/blob/main/docs/en/troubleshooting/01-common-issues.md |
| Model catalog | https://freellmapi.co/models |

---

**Document scope:** FreeLLMAPI installation, configuration, and maintenance on Windows 11.

**Excluded:** Linux installation procedures and individual AI client integrations.
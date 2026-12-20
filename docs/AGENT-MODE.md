# Project Agent

Pick a folder on your computer and let Claude, ChatGPT, or Gemini inspect files, generate images, run approved terminal commands, and apply undoable edits directly in your project.

## Quick start

1. Click the **Agent** tab on the left, next to **Projects**.
2. Click **Choose folder** and pick a folder on your computer.

<img src="images/agent-1-choose-folder.png" width="850" alt="The Agent tab open on the left. The No project folder card has a Choose folder button inside a red box">

3. Keep **Direct chat** selected (the default) and type in **Claude**, **ChatGPT** or **Gemini** like you always do.

A slim toolbar appears above the chat with your folder's name, file count, status indicator (green when active, red when paused, amber while busy), and quick controls: **Undo**, **Stop**, the **Agent toggle**, a **Permission mode** menu (**Supervised**, **Allow some**, **Turbo**), and **Settings** (**Token-Saver** and permissions). Use the **Agent chat** button in the top bar (or switch layouts from the Agent tab) to open the **Split panel** workspace.

<img src="images/agent-2-direct-chat.png" width="850" alt="The bakery-website folder is open. The bar above the chat, inside a red box, shows 3 files, Ready, Token-Saver, Auto-apply, Agent ON and Split panel">

In the **Agent** sidebar on the left, you can:

- Click **+ New Conversation** or use the search box to filter chats across folders.
- Pin important chats to the **Pinned** section (sorted by **Recent** or **A–Z**).
- Expand **Projects** to start a new chat in any folder, or use each row's menu to **Rename**, **Pin**, or **Delete** a conversation.
- Open **Settings** at the bottom of the sidebar to manage folder and API options.

## Two interchangeable layouts

Switch between layouts in one click from the top bar (**Agent chat**) or the **Agent** workspace header:

- **Direct chat (default):** Claude, ChatGPT, or Gemini keeps the full window with the slim Agent toolbar above it. On the first message of a fresh chat, the app shares your folder structure and local tool protocol automatically; follow-up messages pass through untouched. Approval cards drop down only when needed.
- **Split panel:** Shows the live AI tab on the left (toggleable) and the Agent's own chat on the right. Type in the auto-growing composer and press `Enter` to send (`Shift` + `Enter` adds a new line). Attach files or folders via the **+** (**Add Context**) button, paste or drag-and-drop images to see compact thumbnails with full-size previews, and review or edit follow-up prompts inside the collapsible **Queued Messages** card while the agent is busy.

You can drag the vertical edge of the left sidebar (and the divider in **Split panel** mode) horizontally to resize panels. Double-click either divider to snap back to the default width.

## Reviewing changes and editing prompts

- **Changed files summary card:** At the bottom of each turn that edits files, a compact card shows total and per-file `+added -removed` line counts alongside **Undo** and **Review**. Click the header to expand the file list.
- **Right-side Diff Review Panel:** Click **Review** or any file row inside a summary card to inspect unified diffs side by side with the chat — with dual line-number gutters, colored added/removed rows, hunk headers, file tabs, a warning if a file changed on disk afterward, and **Undo**. Press `Esc` or click `×` to close it.
- **Copy & edit prompts:** Hover or focus any user message to reveal **Copy** and **Edit** buttons. Editing opens an inline textarea (`Ctrl` + `Enter` / `Cmd` + `Enter` to save and resend, `Esc` to cancel) that truncates the conversation and AI session history from that turn onward and resends your updated prompt.
- **Readable chat output:** Responses render nested lists, GitHub-style callout alerts (`> [!NOTE]`, `> [!WARNING]`, etc.), syntax-highlighted code blocks and shell commands, colored file badges, copy buttons on replies and command cards, and a jump-to-bottom button when scrolled up.

## Permission modes

Choose a permission mode from the composer or the Direct-chat toolbar (uses native OS menus so popups never clip behind the web view):

- **Supervised:** Asks before every file edit and every shell command.
- **Allow some:** Auto-applies file edits and read-only/verification commands; asks for unknown, chained, or multi-line commands.
- **Turbo:** Auto-applies file edits and runs normal commands automatically; **high-risk commands and deletions still require confirmation**.

## Multi-AI collaboration and failover

When multiple providers are signed in, the Agent can combine them in one task:

- **Image generation:** Ask for an image (for example, *"use Gemini for image creation or ChatGPT, and let Claude do the coding"*). The Agent switches to a ready Gemini or ChatGPT account, captures the generated image, saves it inside your project folder (such as `assets/hero.png`), and hands the exact path back to the coding AI.
- **Office & PDF documents:** Ask the AI to review `.docx`, `.xlsx`, `.pptx`, `.odt`, or `.pdf` files directly in your folder. Pure-Node parsers extract structured text (`read_document`) and can export formatted `.docx` reports (`export_docx`) with backups and Undo, or attach files straight into the chat (`attach_files`, up to 25 MB) when native OCR/reading is needed.
- **Sub-task delegation:** The lead AI can call another signed-in provider for copywriting, research, or code review.
- **Automatic failover:** If your chosen AI runs out of messages, the Agent rotates to the next ready account — or fails over to another ready provider — without losing your project state.

## Safety and one-click Undo

Every local change goes through a validation and backup pipeline:

- **Folder jailing:** The Agent cannot read, write, move, or delete anything outside your selected project folder (and blocks system/app-data roots).
- **Simulated previews:** File changes are simulated against your real folder before touching disk. With **Auto-apply** off, you see a diff preview card before anything writes. With **Auto-apply** on, safe creates and edits apply immediately while still saving full backups.
- **Always asks for risky actions:** Deleting files (`delete_file`) and running shell commands (`run_command`) always pause for your explicit approval, even when **Auto-apply** is on.
- **Warns about dangerous commands:** A command that deletes folders, downloads and runs a script, needs admin rights, changes system settings, touches saved passwords or keys, or uploads data shows a red warning with the reasons. Clicking **Run** then asks you to confirm a second time.
- **Keeps your secrets out of commands:** Commands run without credential environment variables such as API keys, cloud tokens and passwords (`*_TOKEN`, `*_SECRET`, `AWS_*`, `GITHUB_*`, ...). If a build really needs one, run that build yourself in your own terminal.
- **Keeps a record:** Every command you approve, reject or run is written to `agent-command-audit.jsonl` in the app's data folder.
- **One-click Undo:** Every applied batch is written to an undo journal with file backups. Click **Undo** in the bar above the chat, or in the **Recent edits** list in the **Agent** tab, to restore previous contents. Undo checks file hashes so manual edits you made afterward are not silently overwritten.

## Saving free quota with Token-Saver

**Token-Saver** is enabled by default to stretch free-tier limits on Claude, ChatGPT, and Gemini:

- **Turn-1 pre-packing:** Small project files (or files named in your prompt) are loaded locally on Turn 1 so the AI does not waste 2–3 messages reading files before editing.
- **Done-on-apply:** When a final `propose_plan` applies cleanly, the Agent stops immediately instead of sending a redundant confirmation message back to the AI (saving a full round-trip).
- **Compact tool outputs:** Large file reads and terminal outputs are trimmed before returning to the chat.
- **Fresh chat rollover:** The top bar tracks cumulative thread weight (`Fresh chat · 4.2 KB`) and highlights amber when a thread gets heavy (`20 KB+`). Click it to start a fresh chat and drop old thread bloat while keeping all files on disk ready for the next turn.

## Optional API (BYOK) mode

Prefer your own API key or a local model instead of web tabs? Switch from **Web AI** to **API (BYOK)** in the **Agent** tab and click **Configure API**. Built-in presets cover **Groq**, **Ollama (Local)**, **OpenAI**, **OpenRouter**, and **Gemini API**. API keys are encrypted on disk via OS credential storage (`safeStorage`) and are never written in plaintext when encryption is available.

---

[Back to the main page](../README.md). See also: [How to use the app](HOW-TO-USE.md) · [Continue your work](CONTINUE-YOUR-WORK.md) · [Advanced setup](ADVANCED-SETUP.md).

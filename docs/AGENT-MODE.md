# Project Agent

Pick a folder on your computer and let Claude, ChatGPT, or Gemini inspect files, generate images, run approved terminal commands, and apply undoable edits directly in your project.

## Quick start

1. Click the **Agent** tab on the left, next to **Projects**.
2. Click **Choose folder** and pick a folder on your computer.

<img src="images/agent-1-choose-folder.png" width="850" alt="The Agent tab open on the left. The No project folder card has a Choose folder button inside a red box">

3. Keep **Direct chat** selected (the default) and type in **Claude**, **ChatGPT** or **Gemini** like you always do.

A slim bar appears above the chat with your folder's name, how many files it has, what the agent is doing, and quick controls: **Token-Saver**, **Auto-apply**, **Agent ON** (pause or resume the agent) and **Split panel**.

<img src="images/agent-2-direct-chat.png" width="850" alt="The bakery-website folder is open. The bar above the chat, inside a red box, shows 3 files, Ready, Token-Saver, Auto-apply, Agent ON and Split panel">

The folder card on the left has three buttons: **Open** shows the folder in File Explorer, **Change** picks another folder, and **Close** stops working in it. A closed folder stays under **Recent folders**, so you can open it again in one click. The round arrow at the top of the card scans the folder again after you change files yourself.

## Two interchangeable layouts

Switch between layouts in one click from the bar above the chat, the Split panel header, or the **Agent** tab on the left:

- **Direct chat (default):** Claude, ChatGPT, or Gemini keeps the full window. On the first message of a fresh chat, the app shares your folder structure and local tool protocol automatically; follow-up messages pass through untouched. Approval cards only drop down when needed.
- **Split panel:** Shows the live AI tab on the left and the agent's own chat on the right. Type in the box at the bottom and press `Enter` to send (`Shift` + `Enter` adds a new line). With an empty chat, it suggests a few starting requests, like **Summarize this project**.

You can drag the vertical edge of the left sidebar (and the divider in **Split panel** mode) horizontally to resize panels. Double-click either divider to snap back to the default width.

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

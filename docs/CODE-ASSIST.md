# Code Assist

Type a command in Agent chat and the agent works in a focused mode for that job.

| Command | What it does |
| :--- | :--- |
| `/generate <description>` | Writes new code (a snippet, function or module) and checks that it runs. |
| `/refactor [file or area]` | Cleans up structure and readability without changing behaviour. Runs the tests before and after. |
| `/fix [bug or file]` | Finds the root cause, applies the smallest fix and adds a regression test. |
| `/explain [file or area]` | Explains the code in plain language. Never edits files. |
| `/review [file or area]` | Reviews for bugs, security, performance and style, grouped by severity. Never edits files. |
| `/test [file or area]` | Writes unit tests in the project's own test framework, then runs them. |
| `/swarm <task>` | Splits a large task into independent subtasks, delegates them to available AIs, and merges their proposals. |

Type `/` in the Agent box to open a command list. Keep typing to filter it, use the arrow keys to move, and press `Enter` or `Tab` to pick one. `Esc` closes it.

Leave out the file or area and the agent picks the most relevant source files.

Plain phrases also work: *"explain this function"*, *"write unit tests for src/store.js"*, *"fix the crash bug in main.js"*.

Commands also work when a message is queued behind a running task.

`/explain` and `/review` are read-only: the app withholds write/command tools and rejects attempted workspace changes, even if the AI ignores the prompt.

'use strict';

// Code Assist: turns /generate, /refactor, /fix, /explain, /review and /test (or a plain
// phrase such as "explain this function") into a focused task prompt for the agent.

const COMMON_RULES = [
  'Inspect before acting: use search_code (ranked keyword search; try the identifiers the code would use, or synonyms), find_files, search_text and read_text_file (batch several reads in one tool_calls array) so every change is based on the real code, not guesses.',
  'Match the existing language, style, naming and test framework of the project.',
  'Keep changes focused on the request and do not touch unrelated code.',
  'Never claim a change was applied or a test passed unless the tool result confirms it.'
];

const DEFAULT_TARGET = 'the most relevant source files for the request, inferred from the project summary, file list and nearby code';

const MODES = {
  generate: {
    label: 'Code generation',
    aliases: ['generate', 'gen', 'create', 'implement', 'write'],
    readOnly: false,
    requiresTarget: true,
    targetHint: 'Describe what to generate, for example: /generate a function that parses CSV text into objects',
    summary: 'Generate a snippet, function or module from a description',
    rules: [
      'Work out the goal from the request, then look at neighbouring files to reuse existing helpers and follow the same structure.',
      'Create new files with write_text_file and edit existing files with patch_text_file inside a single propose_plan.',
      'Validate inputs, handle errors, and add comments only where the logic is not obvious.',
      'After applying, run the relevant check (tests, typecheck or a quick run) with run_command and fix anything that fails.'
    ]
  },
  refactor: {
    label: 'Refactoring',
    aliases: ['refactor', 'cleanup', 'clean'],
    readOnly: false,
    requiresTarget: false,
    summary: 'Improve structure, readability and performance without changing behaviour',
    rules: [
      'Preserve behaviour exactly. Find the existing tests that cover this code and run them before and after the change with run_command.',
      'If coverage is thin, add characterization tests first.',
      'Improve structure, naming, duplication and readability. Change performance only where there is a clear, explained win.',
      'Prefer small patch_text_file edits over rewriting whole files.',
      'Finish with a short list of what changed and why.'
    ]
  },
  fix: {
    label: 'Bug fixing',
    aliases: ['fix', 'debug', 'bug', 'bugs'],
    readOnly: false,
    requiresTarget: false,
    summary: 'Find the root cause of a bug and fix it',
    rules: [
      'Locate the bug first: read the code path, search related usages, and run the failing test or command if there is one. If no specific bug is named, scan for likely bugs (null access, off-by-one, unhandled promises, race conditions, resource leaks) and fix the confirmed ones.',
      'State the root cause in one or two sentences before changing code.',
      'Apply the smallest correct fix with patch_text_file and add a regression test when the project has a test suite.',
      'Re-run the tests or the failing command to prove the fix, and report the result honestly, including anything still failing.'
    ]
  },
  explain: {
    label: 'Code explanation',
    aliases: ['explain', 'explanation'],
    readOnly: true,
    requiresTarget: false,
    summary: 'Explain code in simple terms',
    rules: [
      'Read the code first. Do not modify any files and do not call propose_plan.',
      'Start with a one-paragraph summary in plain language, then walk through the flow step by step, naming the key functions and files.',
      'Define jargon, point out non-obvious behaviour, and finish with a short example or data flow if it helps.'
    ]
  },
  review: {
    label: 'Code review',
    aliases: ['review', 'audit'],
    readOnly: true,
    requiresTarget: false,
    summary: 'Review code for issues, inefficiencies and best practices',
    rules: [
      'Read the code first. Do not modify any files and do not call propose_plan unless the user asks you to apply fixes.',
      'Check correctness, bugs, error handling, security, performance, readability, duplication and missing tests.',
      'Report findings grouped by severity (critical, major, minor, nit) with file and line references and a concrete suggested fix for each.',
      'End with a short overall verdict and offer to apply the fixes.'
    ]
  },
  test: {
    label: 'Unit test generation',
    aliases: ['test', 'tests', 'unittest', 'unit-test', 'unit-tests'],
    readOnly: false,
    requiresTarget: false,
    summary: 'Generate unit tests for existing code',
    rules: [
      'Detect the test framework from package.json, config files and existing tests (for example node:test, Jest, Vitest, Mocha or pytest) and follow its conventions and file layout.',
      'Read the code under test, then cover normal cases, edge cases, invalid input and error paths. Avoid brittle tests tied to implementation details.',
      'Create or patch test files with propose_plan. Do not change production code. If you find a real bug, report it instead.',
      'Run the tests with run_command, fix mistakes in the tests until they pass, and report the final result honestly.'
    ]
  }
};

MODES.swarm = {
  label: 'Swarm',
  aliases: ['swarm', 'parallel'],
  readOnly: false,
  requiresTarget: true,
  targetHint: 'Describe the big task to split up, for example: /swarm add input validation to every IPC handler',
  summary: 'Split a large task into independent subtasks, delegate them to other AIs and merge their proposals',
  rules: [
    'Plan first: inspect the project (summarize_folder, find_files, search_code, search_text, read_text_file), then split the request into 2 to 4 independent sub-tasks. Sub-tasks must not edit the same file. If the task cannot be split cleanly, say so and do it yourself.',
    'Delegate every sub-task in ONE tool_calls array of ask_provider calls in one turn (delegates answer one after another, so keep every prompt independent of the others). Spread them across the ready providers (claude, gpt, gemini), one sub-task per provider where possible, and give each a short title and the files it owns. Each prompt must be self-contained: delegates cannot see the project, so include the goal, the relevant file paths and code, and ask for exact proposed changes (full code or find/replace pairs) as plain text, not claims that files were edited.',
    'Check each delegate result. If a result has status "error", retry it once, then redo that sub-task yourself. Review every status "ok" result against the real code before using it, because delegates cannot see the project. Never report delegated work as done unless its result has status "ok".',
    'Merge: review the proposed changes against the real files for conflicts, wrong paths, missing imports and mistakes, drop anything that touches a file owned by another sub-task, then apply them yourself in a single propose_plan (you are the only one who writes files).',
    'Verify with run_command (npm test, plus npm run typecheck when TypeScript is involved), fix failures, and finish with a short summary of which sub-task went to which AI and what changed.'
  ]
};

const ALIASES = new Map();
for (const [id, mode] of Object.entries(MODES)) {
  for (const alias of mode.aliases) ALIASES.set(alias, id);
}

const NATURAL = [
  ['test', /^(?:please\s+)?(?:write|add|generate|create)\s+(?:some\s+|the\s+|new\s+)?(?:unit\s+)?tests?\b/i],
  ['explain', /^(?:please\s+)?explain\b/i],
  ['review', /^(?:please\s+)?(?:do\s+a\s+)?(?:code\s+)?review\b/i],
  ['refactor', /^(?:please\s+)?refactor\b/i],
  ['fix', /^(?:please\s+)?(?:fix|debug)\b.*\b(?:bug|error|crash|issue|failing|broken)\b|^(?:please\s+)?find\s+bugs?\b/i]
];

function detectCodeAssist(text) {
  const clean = String(text || '').trim();
  if (!clean) return null;
  const slash = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/i.exec(clean);
  if (slash) {
    const id = ALIASES.get(slash[1].toLowerCase());
    return id ? { id, target: (slash[2] || '').trim(), source: 'slash' } : null;
  }
  for (const [id, re] of NATURAL) {
    if (re.test(clean)) return { id, target: clean, source: 'natural' };
  }
  return null;
}

function buildPrompt(mode, target) {
  const lines = ['[Code assist: ' + mode.label + ']', 'Request: ' + (target || DEFAULT_TARGET), '', 'Rules for this task:'];
  mode.rules.concat(COMMON_RULES).forEach((rule, i) => lines.push((i + 1) + '. ' + rule));
  lines.push('', 'When finished, reply in concise plain text (no tool block) summarising what you found or changed.');
  return lines.join('\n');
}

function expandCodeAssist(text) {
  const hit = detectCodeAssist(text);
  if (!hit) return null;
  const mode = MODES[hit.id];
  if (mode.requiresTarget && !hit.target) return { id: hit.id, error: mode.targetHint };
  return {
    id: hit.id,
    label: mode.label,
    readOnly: mode.readOnly,
    source: hit.source,
    prompt: buildPrompt(mode, hit.target)
  };
}

function listCodeAssistCommands() {
  return Object.entries(MODES).map(([id, mode]) => ({
    id,
    command: '/' + mode.aliases[0],
    label: mode.label,
    summary: mode.summary,
    readOnly: mode.readOnly
  }));
}

module.exports = { detectCodeAssist, expandCodeAssist, listCodeAssistCommands, CODE_ASSIST_MODES: MODES };

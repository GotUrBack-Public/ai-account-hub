'use strict';

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.AIHubActivityGroups = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  function groupForActivity(text) {
    const value = String(text || '');
    if (/command approval|^running:/i.test(value)) return 'Commands';
    if (/delegat/i.test(value)) return 'AI delegation';
    if (/attach|pre-loaded/i.test(value)) return 'Files and context';
    if (/generat(?:e|ing) image/i.test(value)) return 'Image generation';
    if (/summariz|list(?:ing)? |inspect|search|read(?:ing)? |extract|find/i.test(value)) return 'Exploring the project';
    if (/validat|propos|approval|applying|applied|saved|undo/i.test(value)) return 'File changes';
    if (/thinking|starting|working|reconnect|prepar|code generation|refactor|bug fix|code explanation|code review|unit test|swarm/i.test(value)) return 'Planning';
    if (/done|ready|reject|stopp|timed out|failed|error|limit/i.test(value)) return 'Result';
    return 'Progress';
  }

  function groupActivityEntries(entries) {
    const groups = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const label = groupForActivity(entry && entry.text);
      const last = groups[groups.length - 1];
      if (last && last.label === label) {
        last.entries.push(entry);
      } else {
        groups.push({ label, entries: [entry] });
      }
    }
    return groups;
  }

  return { groupForActivity, groupActivityEntries };
});

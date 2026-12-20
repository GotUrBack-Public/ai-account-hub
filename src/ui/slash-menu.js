'use strict';

// Slash-command picker for the Agent composer. Type "/" to open it, keep typing to
// filter, use Up/Down to move, Enter or Tab to pick, Esc to close.
// Keep COMMANDS in sync with src/agent/code-assist.js (test/slash-menu.test.js checks it).
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root && root.document) api.attach(root.document);
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const COMMANDS = [
    { id: 'generate', name: 'generate', aliases: ['gen', 'create', 'implement', 'write'], readOnly: false, description: 'Generate a snippet, function or module from a description' },
    { id: 'refactor', name: 'refactor', aliases: ['cleanup', 'clean'], readOnly: false, description: 'Improve structure, readability and performance without changing behaviour' },
    { id: 'fix', name: 'fix', aliases: ['debug', 'bug', 'bugs'], readOnly: false, description: 'Find the root cause of a bug and fix it' },
    { id: 'explain', name: 'explain', aliases: ['explanation'], readOnly: true, description: 'Explain code in simple terms' },
    { id: 'review', name: 'review', aliases: ['audit'], readOnly: true, description: 'Review code for issues, inefficiencies and best practices' },
    { id: 'test', name: 'test', aliases: ['tests', 'unittest', 'unit-test', 'unit-tests'], readOnly: false, description: 'Generate unit tests for existing code' },
    { id: 'swarm', name: 'swarm', aliases: ['parallel'], readOnly: false, description: 'Split a large task into independent subtasks, delegate them to other AIs and merge their proposals' }
  ];

  // Only a lone "/word" at the very start opens the menu, so paths like /etc/hosts and
  // normal sentences never trigger it.
  function filterCommands(value) {
    const match = /^\/([a-z-]*)$/i.exec(String(value || ''));
    if (!match) return [];
    const query = match[1].toLowerCase();
    if (!query) return COMMANDS.slice();
    return COMMANDS.filter((c) => c.name.startsWith(query) || c.aliases.some((a) => a.startsWith(query)));
  }

  const STYLE = [
    '.agent-composer-wrap{position:relative}',
    '.agent-slash-menu{position:absolute;left:0;right:0;bottom:100%;margin-bottom:8px;z-index:40;max-height:264px;overflow-y:auto;padding:4px;border-radius:12px;background:#15151a;border:1px solid rgba(255,255,255,.09);box-shadow:0 12px 32px rgba(0,0,0,.45)}',
    '.agent-slash-menu.hidden{display:none}',
    '.agent-slash-item{display:flex;align-items:baseline;gap:10px;padding:7px 10px;border-radius:8px;cursor:pointer;font-size:13px;line-height:1.35;color:#8c8c96}',
    '.agent-slash-item.is-active{background:rgba(255,255,255,.07)}',
    '.agent-slash-name{flex:none;font-weight:600;color:#ececf1}',
    '.agent-slash-desc{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.agent-slash-tag{flex:none;margin-left:auto;padding:1px 6px;border-radius:6px;font-size:11px;background:rgba(255,255,255,.08);color:#a9a9b3}'
  ].join('');

  function attach(doc) {
    const input = doc.getElementById('agent-prompt-input');
    const wrap = input && input.closest ? input.closest('.agent-composer-wrap') : null;
    if (!input || !wrap || doc.getElementById('agent-slash-menu')) return null;

    const style = doc.createElement('style');
    style.textContent = STYLE;
    doc.head.appendChild(style);

    const menu = doc.createElement('div');
    menu.id = 'agent-slash-menu';
    menu.className = 'agent-slash-menu hidden';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', 'Skills');
    wrap.appendChild(menu);
    input.setAttribute('aria-controls', 'agent-slash-menu');
    input.setAttribute('aria-expanded', 'false');

    let items = [];
    let active = 0;
    let dismissed = false;

    function render() {
      menu.textContent = '';
      items.forEach((cmd, index) => {
        const row = doc.createElement('div');
        row.className = 'agent-slash-item' + (index === active ? ' is-active' : '');
        row.id = 'agent-slash-opt-' + cmd.id;
        row.dataset.index = String(index);
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', index === active ? 'true' : 'false');
        const name = doc.createElement('span');
        name.className = 'agent-slash-name';
        name.textContent = cmd.name;
        const desc = doc.createElement('span');
        desc.className = 'agent-slash-desc';
        desc.textContent = cmd.description;
        row.appendChild(name);
        row.appendChild(desc);
        if (cmd.readOnly) {
          const tag = doc.createElement('span');
          tag.className = 'agent-slash-tag';
          tag.textContent = 'read-only';
          row.appendChild(tag);
        }
        menu.appendChild(row);
      });
      const current = items[active];
      if (current) input.setAttribute('aria-activedescendant', 'agent-slash-opt-' + current.id);
      else input.removeAttribute('aria-activedescendant');
      const activeRow = menu.querySelector('.is-active');
      if (activeRow && activeRow.scrollIntoView) activeRow.scrollIntoView({ block: 'nearest' });
    }

    function refresh() {
      items = dismissed || input.disabled ? [] : filterCommands(input.value);
      if (active >= items.length) active = 0;
      menu.classList.toggle('hidden', items.length === 0);
      input.setAttribute('aria-expanded', items.length > 0 ? 'true' : 'false');
      render();
    }

    function choose(cmd) {
      if (!cmd) return;
      input.value = '/' + cmd.name + ' ';
      input.focus();
      const end = input.value.length;
      if (input.setSelectionRange) input.setSelectionRange(end, end);
      // Lets the composer resize and update its send button.
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    input.addEventListener('input', () => {
      dismissed = false;
      active = 0;
      refresh();
    });
    input.addEventListener('focus', refresh);
    input.addEventListener('blur', () => {
      items = [];
      menu.classList.add('hidden');
      input.setAttribute('aria-expanded', 'false');
    });
    // Registered before renderer.js so Enter picks a command instead of sending "/".
    input.addEventListener('keydown', (e) => {
      if (items.length === 0 || e.isComposing) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        active = (active + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
        render();
      } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        e.stopImmediatePropagation();
        choose(items[active]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismissed = true;
        refresh();
      }
    }, true);
    menu.addEventListener('mousedown', (e) => {
      // Keep focus in the textarea.
      e.preventDefault();
      const row = e.target.closest ? e.target.closest('.agent-slash-item') : null;
      if (row) choose(items[Number(row.dataset.index)]);
    });
    menu.addEventListener('mousemove', (e) => {
      const row = e.target.closest ? e.target.closest('.agent-slash-item') : null;
      const index = row ? Number(row.dataset.index) : -1;
      if (index >= 0 && index !== active) {
        active = index;
        render();
      }
    });
    return { refresh };
  }

  return { COMMANDS, filterCommands, attach };
});

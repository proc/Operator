'use strict';
// What the agent is doing right now, in plain words, for the status line under the message box:
// "Reading agent.js", "Running npm test", "Searching for “renderStatus”" rather than "Running bash…".

const clip = (s, n = 64) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };
const base = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop();
const host = (u) => { try { return new URL(/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : `https://${u}`).host.replace(/^www\./, ''); } catch { return clip(u, 40); } };
const humanize = (name) => String(name || 'tool').replace(/^mcp__/, '').replace(/__/g, ': ').replace(/[_-]+/g, ' ').trim();

/**
 * A short present-tense phrase for a tool call. `args` may be missing or partial (while the
 * call is still streaming), so every branch degrades to a generic phrase.
 */
function describeActivity(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  const file = base(a.path || a.file_path);
  switch (name) {
    case 'read_file': return file ? `Reading ${file}` : 'Reading a file';
    case 'write_file': return file ? `Writing ${file}` : 'Writing a file';
    case 'edit_file': return file ? `Editing ${file}` : 'Editing a file';
    case 'list_dir': return `Listing ${file || 'the folder'}`;
    case 'glob': return a.pattern ? `Finding files matching ${clip(a.pattern, 40)}` : 'Finding files';
    case 'grep': return a.pattern ? `Searching for “${clip(a.pattern, 40)}”` : 'Searching the code';
    case 'bash': return a.command ? `Running ${clip(String(a.command).split('\n')[0], 56)}` : 'Running a command';
    case 'bash_output': return 'Checking command output';
    case 'kill_shell': return 'Stopping a command';
    case 'web_fetch': return a.url ? `Fetching ${host(a.url)}` : 'Fetching a page';
    case 'web_search': return a.query ? `Searching the web for “${clip(a.query, 44)}”` : 'Searching the web';
    case 'deep_research': return a.question ? `Researching ${clip(a.question, 52)}` : 'Researching';
    case 'todo_write': return 'Updating the task list';
    case 'task': return a.description ? `Starting a sub-agent: ${clip(a.description, 44)}` : 'Starting a sub-agent';
    case 'task_output': return 'Checking on background tasks';
    case 'task_cancel': return 'Stopping a background task';
    case 'browser_navigate': return a.url ? `Opening ${host(a.url)}` : 'Opening a page';
    case 'browser_screenshot': return 'Taking a screenshot';
    case 'browser_read_page': case 'browser_get_text': return 'Reading the page';
    case 'browser_find': return a.query ? `Looking for “${clip(a.query, 40)}” on the page` : 'Looking through the page';
    case 'browser_click': return 'Clicking on the page';
    case 'browser_type': case 'browser_form_input': return 'Filling in the page';
    case 'browser_key': return 'Pressing keys in the browser';
    case 'browser_scroll': return 'Scrolling the page';
    case 'browser_javascript': return 'Running a script in the page';
    case 'browser_logs': return 'Reading the browser logs';
    case 'browser_tabs': return 'Managing browser tabs';
    case 'browser_resize': return 'Resizing the browser';
    case 'list_scheduled_tasks': return 'Listing scheduled tasks';
    case 'create_scheduled_task': return 'Creating a scheduled task';
    case 'update_scheduled_task': return 'Updating a scheduled task';
    case 'delete_scheduled_task': return 'Deleting a scheduled task';
    case 'run_scheduled_task': return 'Running a scheduled task';
    default: return name ? `Using ${clip(humanize(name), 48)}` : 'Preparing the next step';
  }
}

module.exports = { describeActivity };

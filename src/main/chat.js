'use strict';
// Chat sessions: plain conversations that belong to no project and get no coding tools (files,
// shell, sub-agents, browser). They keep the web tools, connectors and MCP servers. A chat is a
// session with `kind: 'chat'`; its `cwd` is a private folder under the app's data, never a project's.
const fs = require('fs');
const path = require('path');

const isChat = (s) => s?.kind === 'chat';

/** The folder chats use as their working directory (for downloads and attachments), created on demand. */
function chatDir(userData) {
  const dir = path.join(userData, 'chats');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = { isChat, chatDir };

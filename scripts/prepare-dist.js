#!/usr/bin/env node
'use strict';
// Before electron-builder: make sure folders the build config copies from exist, so a build
// without the optional Whisper engine still succeeds (dictation then uses Vosk or a provider).
//   node scripts/prepare-dist.js win32-x64
const fs = require('fs');
const path = require('path');
const target = process.argv[2] || `${process.platform}-${process.arch}`;
const dir = path.join(__dirname, '..', 'vendor', 'whisper', target);
fs.mkdirSync(dir, { recursive: true });
const has = fs.readdirSync(dir).some((f) => /^whisper-server(\.exe)?$/.test(f));
console.log(`  • Whisper engine for ${target}: ${has ? 'included' : 'not built (offline Whisper dictation will be unavailable; Vosk still works)'}`);

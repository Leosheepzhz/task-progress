#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { TaskBoardStore } from './store.mjs';
import { createTaskProgressServer } from './protocol.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function isUnexpandedPlaceholder(val) {
  return /\$\{[A-Za-z0-9_]+\}/.test(val);
}

function validateDataDirCandidate(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || isUnexpandedPlaceholder(trimmed)) return '';
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return '';
  const resolved = path.resolve(trimmed);
  if (path.parse(resolved).root === resolved) return '';
  return resolved;
}

export function resolveDataDir(argv = []) {
  const candidates = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      candidates.push(arg.slice('--data-dir='.length));
    } else if (arg.startsWith('--data_dir=')) {
      candidates.push(arg.slice('--data_dir='.length));
    } else if ((arg === '--data-dir' || arg === '--data_dir') && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      candidates.push(argv[i + 1]);
      i += 1;
    }
  }
  if (process.env.PLUGIN_DATA) {
    candidates.push(process.env.PLUGIN_DATA);
  }
  for (const c of candidates) {
    const valid = validateDataDirCandidate(c);
    if (valid) return valid;
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'task-progress');
}

function realPathSafe(p) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(p)
      : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function normalizePathKey(p) {
  const real = realPathSafe(p);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function resolveDefaultHtmlPath() {
  // Support both bundled `server/dist/server.mjs` and unbundled `server/index.mjs` (including --preserve-symlinks-main)
  const realDir = path.dirname(realPathSafe(__filename));
  const sibling = path.join(realDir, 'app.html');
  if (fs.existsSync(sibling)) return sibling;
  return path.join(realDir, 'dist', 'app.html');
}

function resolveServerRootDir() {
  const realDir = path.dirname(realPathSafe(__filename));
  if (path.basename(realDir) === 'dist') {
    const parent = path.dirname(realDir);
    if (
      fs.existsSync(path.join(parent, 'package.json')) ||
      fs.existsSync(path.join(parent, 'index.mjs'))
    ) {
      return parent;
    }
  }
  return realDir;
}

async function main() {
  const dataDir = resolveDataDir(process.argv.slice(2));
  const htmlPath = resolveDefaultHtmlPath();
  const allowedHtmlRoot = resolveServerRootDir();
  const store = new TaskBoardStore(dataDir);
  const server = createTaskProgressServer({ store, htmlPath, allowedHtmlRoot });
  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = async (exitCode = 0) => {
    if (closing) return;
    closing = true;
    try {
      await server.close();
    } catch {
      // ignore close errors
    }
    process.exit(exitCode);
  };

  transport.onclose = () => {
    void shutdown(0);
  };

  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.stdin.once('end', () => void shutdown(0));
  process.stdin.once('close', () => void shutdown(0));
  process.on('uncaughtException', (err) => {
    console.error('[task-progress] Uncaught exception:', err);
    void shutdown(1);
  });
  process.on('unhandledRejection', (err) => {
    console.error('[task-progress] Unhandled rejection:', err);
  });

  await server.connect(transport);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  normalizePathKey(process.argv[1]) === normalizePathKey(__filename);

if (isEntrypoint) {
  main().catch((err) => {
    console.error('[task-progress] Fatal startup error:', err);
    process.exit(1);
  });
}

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  VALID_STATUSES,
  RESERVED_KEYS,
  clipSafeText,
  sanitizeIdentifier,
  sanitizeGroupName,
  safeStatus,
  sanitizeLocalFilePath,
} from './path-safety.mjs';

export { VALID_STATUSES };

const MAX_BOARDS = 40;
const MAX_ITEMS_PER_BOARD = 200;
const MAX_TITLE_LEN = 160;
const MAX_GROUP_LEN = 80;
const MAX_WORKSPACE_LEN = 80;
const MAX_ID_LEN = 96;
const MAX_SUMMARY_LEN = 400;
const MAX_NOTE_LEN = 2000;
const MAX_FILES_PER_ITEM = 12;
const MAX_FILE_PATH_LEN = 260;
const MAX_COLLAPSED_GROUPS = 100;
const MAX_UNDO_STACK = 3;
const UNDO_TTL_MS = 10 * 1000; // 10s backend grace window (UI toast is 5.2s + hover pause)
const MAX_USER_CHANGE_NOTES = 6;
const MAX_STORE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SAVE_PAYLOAD_BYTES = 12 * 1024 * 1024;
const MAX_CORRUPT_BACKUPS = 3;
const STALE_LOCK_MS = 10 * 1000;
const LOCK_WAIT_TIMEOUT_MS = 3000;
const COMPLETED_BOARD_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days for unpinned completed boards
const STALE_IN_PROGRESS_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_TRAJECTORY_MAX_BYTES = 750 * 1024;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const TRANSIENT_IO_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN']);

function sleepSync(ms) {
  const wait = Math.max(1, Math.min(250, Math.floor(ms)));
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, wait);
  } catch {
    const until = Date.now() + wait;
    while (Date.now() < until) {
      // fallback only if Atomics.wait unavailable
    }
  }
}

function safeJsonParse(raw) {
  return JSON.parse(raw, (key, value) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return undefined;
    }
    return value;
  });
}

function normalizeFiles(files, fallback = []) {
  const src = files === undefined ? fallback : files;
  if (!Array.isArray(src)) return [];
  const seen = new Set();
  const out = [];
  for (const f of src) {
    if (typeof f !== 'string') continue;
    const clean = sanitizeLocalFilePath(f, MAX_FILE_PATH_LEN);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_FILES_PER_ITEM) break;
  }
  return out;
}

function makeId(prefix) {
  const rand = crypto.randomBytes(3).toString('hex');
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function validGroupKeysForBoard(board) {
  const items = Array.isArray(board?.items) ? board.items : [];
  const hasNamed = items.some((i) => i.group && i.group.trim().length > 0);
  if (!hasNamed) return new Set(['__default__']);
  const keys = new Set();
  for (const it of items) {
    const g = (it.group || '').trim();
    keys.add(g || '__ungrouped__');
  }
  return keys;
}

function sanitizeCollapsedGroups(rawList, board) {
  if (!Array.isArray(rawList)) return [];
  const validKeys = validGroupKeysForBoard(board);
  const out = [];
  const seen = new Set();
  for (const k of rawList) {
    if (typeof k !== 'string') continue;
    const trimmed = clipSafeText(k, MAX_GROUP_LEN);
    if (!trimmed || seen.has(trimmed) || !validKeys.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_COLLAPSED_GROUPS) break;
  }
  return out;
}

function buildSearchBlob(board) {
  const parts = [board.workspace || '', board.title || '', board.summary || ''];
  for (const it of Array.isArray(board.items) ? board.items : []) {
    if (it.group) parts.push(it.group);
    if (it.title) parts.push(it.title);
    if (it.note) parts.push(it.note.slice(0, 60));
  }
  return parts.filter(Boolean).join(' ').slice(0, 320);
}

export function computeBoardStats(board, now = Date.now()) {
  const items = Array.isArray(board?.items) ? board.items : [];
  let done = 0;
  let inProgress = 0;
  let staleInProgress = 0;
  let pending = 0;
  let blocked = 0;
  let pendingAiAckCount = 0;
  let totalElapsedMs = 0;

  let activeStep = null;
  let blockedStep = null;
  let pendingStep = null;

  for (const item of items) {
    if (item.pendingAiAck) pendingAiAckCount += 1;

    if (item.status === 'done') done += 1;
    else if (item.status === 'in_progress') {
      inProgress += 1;
      const lastTouch = item.updatedAt || item.startedAt || now;
      if (now - lastTouch >= STALE_IN_PROGRESS_MS) {
        staleInProgress += 1;
      }
      if (!activeStep) activeStep = item;
    } else if (item.status === 'blocked') {
      blocked += 1;
      if (!blockedStep) blockedStep = item;
    } else {
      pending += 1;
      if (!pendingStep) pendingStep = item;
    }

    const base = typeof item.elapsedMs === 'number' && Number.isFinite(item.elapsedMs) && item.elapsedMs > 0 ? item.elapsedMs : 0;
    const running =
      item.status === 'in_progress' && typeof item.startedAt === 'number' && Number.isFinite(item.startedAt) && item.startedAt > 0
        ? Math.max(0, now - item.startedAt)
        : 0;
    totalElapsedMs += base + running;
  }

  const total = items.length;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const focus = activeStep || blockedStep || pendingStep || null;
  return {
    total,
    done,
    inProgress,
    staleInProgress,
    pending,
    blocked,
    pendingAiAckCount,
    percent,
    totalElapsedMs,
    currentStepTitle: focus ? focus.title : '',
    currentStepStatus: focus ? focus.status : (total > 0 && done === total ? 'done' : ''),
  };
}

function applyStatusTransition(item, nextStatus, now) {
  const prevStatus = safeStatus(item.status, 'pending');
  const target = safeStatus(nextStatus, prevStatus);

  if (prevStatus === 'in_progress' && target !== 'in_progress') {
    if (typeof item.startedAt === 'number' && item.startedAt > 0) {
      item.elapsedMs = (item.elapsedMs || 0) + Math.max(0, now - item.startedAt);
    }
    item.startedAt = null;
  }

  if (target === 'in_progress' && prevStatus !== 'in_progress') {
    item.startedAt = now;
    item.completedAt = null;
  } else if (target === 'done') {
    if (prevStatus !== 'done') {
      item.completedAt = now;
    }
    item.startedAt = null;
  } else if (target === 'pending' || target === 'blocked') {
    item.completedAt = null;
  }

  item.status = target;
  item.updatedAt = now;
}

function createNormalizedItem(raw, now, existing = null, { sourceOverride = null, markPendingAck = null } = {}) {
  const srcRaw = raw && typeof raw === 'object' ? raw : {};
  const id = sanitizeIdentifier(srcRaw.id, MAX_ID_LEN) || sanitizeIdentifier(existing?.id, MAX_ID_LEN) || makeId('item');
  const title = clipSafeText(srcRaw.title ?? existing?.title ?? '未命名步骤', MAX_TITLE_LEN) || '未命名步骤';
  const group =
    srcRaw.group !== undefined
      ? sanitizeGroupName(srcRaw.group, MAX_GROUP_LEN)
      : sanitizeGroupName(existing?.group || '', MAX_GROUP_LEN);
  const note =
    srcRaw.note !== undefined
      ? clipSafeText(srcRaw.note, MAX_NOTE_LEN, { multiline: true })
      : clipSafeText(existing?.note || '', MAX_NOTE_LEN, { multiline: true });
  const files = normalizeFiles(srcRaw.files, existing?.files || []);
  const nextStatus = safeStatus(srcRaw.status, safeStatus(existing?.status, 'pending'));
  const source = sourceOverride || (existing?.source === 'user' ? 'user' : srcRaw.source === 'user' ? 'user' : 'ai');
  const pendingAiAck = markPendingAck !== null ? Boolean(markPendingAck) : Boolean(existing?.pendingAiAck);

  if (existing) {
    // Rebuild strictly from allowlisted fields (never spread unknown persisted properties)
    const updated = {
      id,
      title,
      group,
      status: safeStatus(existing.status, 'pending'),
      note,
      files,
      source,
      pendingAiAck,
      createdAt: typeof existing.createdAt === 'number' && Number.isFinite(existing.createdAt) ? existing.createdAt : now,
      updatedAt: typeof existing.updatedAt === 'number' && Number.isFinite(existing.updatedAt) ? existing.updatedAt : now,
      startedAt: typeof existing.startedAt === 'number' && Number.isFinite(existing.startedAt) && existing.startedAt > 0 ? existing.startedAt : null,
      completedAt: typeof existing.completedAt === 'number' && Number.isFinite(existing.completedAt) && existing.completedAt > 0 ? existing.completedAt : null,
      elapsedMs: typeof existing.elapsedMs === 'number' && Number.isFinite(existing.elapsedMs) && existing.elapsedMs >= 0 ? existing.elapsedMs : 0,
    };
    applyStatusTransition(updated, nextStatus, now);
    return updated;
  }

  return {
    id,
    title,
    group,
    status: nextStatus,
    note,
    files,
    source,
    pendingAiAck,
    createdAt: now,
    updatedAt: now,
    startedAt: nextStatus === 'in_progress' ? now : null,
    completedAt: nextStatus === 'done' ? now : null,
    elapsedMs: 0,
  };
}

function appendUserChangeNote(board, msg) {
  const clean = clipSafeText(msg, 180);
  if (!clean) return;
  if (!Array.isArray(board.userChangeNotes)) board.userChangeNotes = [];
  if (board.userChangeNotes[board.userChangeNotes.length - 1] !== clean) {
    board.userChangeNotes.push(clean);
  }
  if (board.userChangeNotes.length > MAX_USER_CHANGE_NOTES) {
    board.userChangeNotes = board.userChangeNotes.slice(-MAX_USER_CHANGE_NOTES);
  }
  board.userModifiedPendingAck = true;
}

function assertNotSymlink(targetPath, label) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Security refusal: ${label} must not be a symbolic link`);
  }
  return st;
}

function hardenPermissions(targetPath, mode) {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // ignore on filesystems that don't support POSIX chmod
  }
}

function cloneBoard(board) {
  return safeJsonParse(JSON.stringify(board));
}

export class TaskBoardStore {
  constructor(dataDir) {
    if (typeof dataDir !== 'string' || !dataDir.trim() || dataDir.includes('\0')) {
      throw new Error('Invalid dataDir');
    }
    this.dataDir = path.resolve(dataDir);
    if (path.parse(this.dataDir).root === this.dataDir) {
      throw new Error('Refusing to use filesystem root as dataDir');
    }
    this.filePath = path.join(this.dataDir, 'boards.json');
    this.lockPath = path.join(this.dataDir, 'boards.lock');
    this._lastMtimeMs = -1;
    this._lastCtimeMs = -1;
    this._lastSize = -1;
    this._lastIno = -1;
    this._undoStack = [];
    this._ensureDataDir();
    this.state = this._load(true);
  }

  _ensureDataDir() {
    assertNotSymlink(this.dataDir, 'dataDir');
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const st = assertNotSymlink(this.dataDir, 'dataDir');
    if (st && !st.isDirectory()) {
      throw new Error('dataDir exists and is not a directory');
    }
    hardenPermissions(this.dataDir, 0o700);
  }

  _withFileLock(fn) {
    this._ensureDataDir();
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
    const lockToken = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    while (true) {
      let fd = null;
      try {
        assertNotSymlink(this.lockPath, 'lockPath');
        fd = fs.openSync(this.lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: lockToken, ts: Date.now() }), 'utf8');
        } finally {
          // Close immediately so Windows NTFS never leaves the lockfile in STATUS_DELETE_PENDING
          fs.closeSync(fd);
          fd = null;
        }
        hardenPermissions(this.lockPath, 0o600);
        break;
      } catch (err) {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // ignore
          }
          fd = null;
        }
        if (err && (err.code === 'EEXIST' || TRANSIENT_IO_CODES.has(err.code))) {
          if (err.code === 'EEXIST') {
            try {
              const st = fs.lstatSync(this.lockPath);
              if (!st.isSymbolicLink() && Date.now() - st.mtimeMs > STALE_LOCK_MS) {
                // Atomically claim stale lock via rename before unlinking to eliminate dual-unlink TOCTOU
                const staleClaim = `${this.lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
                try {
                  fs.renameSync(this.lockPath, staleClaim);
                  try {
                    fs.unlinkSync(staleClaim);
                  } catch {
                    // ignore
                  }
                  continue;
                } catch {
                  // another process reclaimed or refreshed the lock
                }
              }
            } catch {
              // lock disappeared, retry
            }
          }
          if (Date.now() >= deadline) {
            throw new Error('Timed out acquiring boards.json lock');
          }
          sleepSync(20);
          continue;
        }
        throw err;
      }
    }
    try {
      return fn();
    } finally {
      // Only remove lockfile if it still holds our ownership token (never unlink another process's live lock)
      try {
        const st = fs.lstatSync(this.lockPath);
        if (!st.isSymbolicLink() && st.isFile() && st.size <= 4096) {
          const raw = fs.readFileSync(this.lockPath, 'utf8');
          const parsed = safeJsonParse(raw);
          if (parsed && parsed.token === lockToken) {
            fs.unlinkSync(this.lockPath);
          }
        }
      } catch {
        // ignore if already gone or replaced
      }
    }
  }

  _emptyState() {
    return {
      version: 3,
      activeBoardId: null,
      boards: [],
    };
  }

  _normalizeBoard(raw, now = Date.now()) {
    const b = raw && typeof raw === 'object' ? raw : {};
    const id = sanitizeIdentifier(b.id, MAX_ID_LEN) || makeId('board');
    const createdAt = typeof b.createdAt === 'number' && Number.isFinite(b.createdAt) ? b.createdAt : now;
    const updatedAt = typeof b.updatedAt === 'number' && Number.isFinite(b.updatedAt) ? b.updatedAt : createdAt;

    const rawItems = Array.isArray(b.items) ? b.items.slice(0, MAX_ITEMS_PER_BOARD) : [];
    const seenItemIds = new Set();
    const items = [];
    for (const rawIt of rawItems) {
      if (!rawIt || typeof rawIt !== 'object') continue;
      const itemId = sanitizeIdentifier(rawIt.id, MAX_ID_LEN) || makeId('item');
      if (seenItemIds.has(itemId)) continue;
      seenItemIds.add(itemId);
      const status = safeStatus(rawIt.status, 'pending');
      items.push({
        id: itemId,
        title: clipSafeText(rawIt.title ?? '未命名步骤', MAX_TITLE_LEN) || '未命名步骤',
        group: sanitizeGroupName(rawIt.group || '', MAX_GROUP_LEN),
        status,
        note: clipSafeText(rawIt.note || '', MAX_NOTE_LEN, { multiline: true }),
        files: normalizeFiles(rawIt.files, []),
        source: rawIt.source === 'user' ? 'user' : 'ai',
        pendingAiAck: Boolean(rawIt.pendingAiAck),
        createdAt: typeof rawIt.createdAt === 'number' && Number.isFinite(rawIt.createdAt) ? rawIt.createdAt : createdAt,
        updatedAt: typeof rawIt.updatedAt === 'number' && Number.isFinite(rawIt.updatedAt) ? rawIt.updatedAt : updatedAt,
        startedAt:
          status === 'in_progress' && typeof rawIt.startedAt === 'number' && Number.isFinite(rawIt.startedAt) && rawIt.startedAt > 0
            ? rawIt.startedAt
            : null,
        completedAt:
          status === 'done' && typeof rawIt.completedAt === 'number' && Number.isFinite(rawIt.completedAt) && rawIt.completedAt > 0
            ? rawIt.completedAt
            : null,
        elapsedMs:
          typeof rawIt.elapsedMs === 'number' && Number.isFinite(rawIt.elapsedMs) && rawIt.elapsedMs >= 0
            ? rawIt.elapsedMs
            : 0,
      });
    }

    const userChangeNotes = Array.isArray(b.userChangeNotes)
      ? b.userChangeNotes
          .map((n) => clipSafeText(n, 180))
          .filter(Boolean)
          .slice(-MAX_USER_CHANGE_NOTES)
      : [];

    const board = {
      id,
      title: clipSafeText(b.title || '未命名任务板', MAX_TITLE_LEN) || '未命名任务板',
      summary: clipSafeText(b.summary || '', MAX_SUMMARY_LEN),
      workspace: clipSafeText(b.workspace || '', MAX_WORKSPACE_LEN),
      conversationId: sanitizeIdentifier(b.conversationId, MAX_ID_LEN),
      pinned: Boolean(b.pinned),
      userModifiedPendingAck: Boolean(b.userModifiedPendingAck),
      userChangeNotes,
      createdAt,
      updatedAt,
      collapsedGroups: [],
      items,
    };
    board.collapsedGroups = sanitizeCollapsedGroups(b.collapsedGroups, board);
    return board;
  }

  _rotateCorruptBackups() {
    try {
      const files = fs
        .readdirSync(this.dataDir)
        .filter((f) => f.startsWith('boards.json.corrupt.'))
        .sort();
      if (files.length > MAX_CORRUPT_BACKUPS) {
        for (const old of files.slice(0, files.length - MAX_CORRUPT_BACKUPS)) {
          try {
            fs.unlinkSync(path.join(this.dataDir, old));
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  _quarantineCorruptLocked() {
    const st = assertNotSymlink(this.filePath, 'boards.json');
    if (!st || !st.isFile()) {
      return this._emptyState();
    }
    const raw = fs.readFileSync(this.filePath, 'utf8');
    // Re-verify under lock: another process may have already written a valid boards.json
    try {
      const parsed = safeJsonParse(raw);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.boards)) {
        return this._hydrateParsedState(parsed, st);
      }
    } catch {
      // still corrupt under lock -> safe to quarantine
    }

    try {
      const backup = `${this.filePath}.corrupt.${Date.now()}.${crypto.randomBytes(2).toString('hex')}`;
      try {
        fs.renameSync(this.filePath, backup);
      } catch {
        fs.writeFileSync(backup, raw, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        try {
          fs.unlinkSync(this.filePath);
        } catch {
          this._lastMtimeMs = st.mtimeMs;
          this._lastCtimeMs = st.ctimeMs;
          this._lastSize = st.size;
          this._lastIno = st.ino;
          hardenPermissions(backup, 0o600);
          this._rotateCorruptBackups();
          return this._emptyState();
        }
      }
      hardenPermissions(backup, 0o600);
      this._rotateCorruptBackups();
    } catch (backupErr) {
      console.error('[task-progress] Failed to write corrupt backup:', backupErr?.message || backupErr);
    }
    this._lastMtimeMs = -1;
    this._lastCtimeMs = -1;
    this._lastSize = -1;
    this._lastIno = -1;
    return this._emptyState();
  }

  _hydrateParsedState(parsed, st) {
    this._lastMtimeMs = st.mtimeMs;
    this._lastCtimeMs = st.ctimeMs;
    this._lastSize = st.size;
    this._lastIno = st.ino;

    const seenBoards = new Set();
    const boards = [];
    for (const b of parsed.boards.slice(0, MAX_BOARDS)) {
      const norm = this._normalizeBoard(b);
      if (!seenBoards.has(norm.id)) {
        seenBoards.add(norm.id);
        boards.push(norm);
      }
    }
    const activeId = sanitizeIdentifier(parsed.activeBoardId, MAX_ID_LEN) || null;
    return {
      version: 3,
      activeBoardId: activeId && seenBoards.has(activeId) ? activeId : boards[0]?.id || null,
      boards,
    };
  }

  _load(force = false, { holdingLock = false } = {}) {
    let lastTransientErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let st;
      try {
        st = assertNotSymlink(this.filePath, 'boards.json');
      } catch (err) {
        if (err && TRANSIENT_IO_CODES.has(err.code) && attempt < 3) {
          lastTransientErr = err;
          sleepSync(20 * (attempt + 1));
          continue;
        }
        throw err;
      }

      if (!st) {
        this._lastMtimeMs = -1;
        this._lastCtimeMs = -1;
        this._lastSize = -1;
        this._lastIno = -1;
        return this._emptyState();
      }
      if (!st.isFile()) {
        throw new Error('boards.json is not a regular file');
      }
      if (st.size > MAX_STORE_FILE_BYTES) {
        throw new Error(`boards.json exceeds safety limit (${MAX_STORE_FILE_BYTES} bytes)`);
      }

      if (
        !force &&
        this.state &&
        st.mtimeMs === this._lastMtimeMs &&
        st.ctimeMs === this._lastCtimeMs &&
        st.size === this._lastSize &&
        st.ino === this._lastIno
      ) {
        return this.state;
      }

      let raw;
      try {
        raw = fs.readFileSync(this.filePath, 'utf8');
      } catch (err) {
        if (err && TRANSIENT_IO_CODES.has(err.code) && attempt < 3) {
          lastTransientErr = err;
          sleepSync(25 * (attempt + 1));
          continue;
        }
        throw err;
      }

      let parsed;
      try {
        parsed = safeJsonParse(raw);
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.boards)) {
          const schemaErr = new Error('Invalid boards.json schema');
          schemaErr.isSchemaCorrupt = true;
          throw schemaErr;
        }
      } catch (err) {
        if (err instanceof SyntaxError || err?.isSchemaCorrupt) {
          console.error('[task-progress] Corrupt boards.json detected, verifying under lock:', err.message);
          if (holdingLock) {
            return this._quarantineCorruptLocked();
          }
          return this._withFileLock(() => this._quarantineCorruptLocked());
        }
        throw err;
      }

      return this._hydrateParsedState(parsed, st);
    }

    throw lastTransientErr || new Error('Failed to load boards.json');
  }

  _pruneUndoStack(now = Date.now()) {
    this._undoStack = this._undoStack.filter((u) => now - u.ts <= UNDO_TTL_MS);
  }

  _pushUndo(entry, now = Date.now()) {
    this._pruneUndoStack(now);
    this._undoStack.push({ ...entry, ts: now });
    if (this._undoStack.length > MAX_UNDO_STACK) {
      this._undoStack.shift();
    }
  }

  _pruneStaleAndExcessBoards(now = Date.now()) {
    const activeId = this.state.activeBoardId;
    // Soft TTL: prune unpinned, non-active, 100%-done boards older than 30 days
    this.state.boards = this.state.boards.filter((b) => {
      if (b.pinned || b.id === activeId) return true;
      const st = computeBoardStats(b, now);
      const isCompleted = st.total > 0 && st.done === st.total;
      if (isCompleted && now - (b.updatedAt || b.createdAt || now) > COMPLETED_BOARD_TTL_MS) {
        return false;
      }
      return true;
    });

    if (this.state.boards.length > MAX_BOARDS) {
      this.state.boards.sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });
      const kept = this.state.boards.slice(0, MAX_BOARDS);
      if (activeId && !kept.some((b) => b.id === activeId)) {
        const active = this.state.boards.find((b) => b.id === activeId);
        if (active) kept[kept.length - 1] = active;
      }
      this.state.boards = kept;
    }
  }

  _save(now = Date.now()) {
    // Invalidate read cache upfront so a failed write can never serve stale mutated in-memory state
    this._lastMtimeMs = -1;
    this._lastCtimeMs = -1;
    this._lastSize = -1;
    this._lastIno = -1;
    this._ensureDataDir();
    assertNotSymlink(this.filePath, 'boards.json');
    this._pruneStaleAndExcessBoards(now);

    // Compact JSON reduces disk IO and parse latency ~40%
    let payload = JSON.stringify(this.state);
    // Guarantee persisted file never exceeds MAX_SAVE_PAYLOAD_BYTES (< MAX_STORE_FILE_BYTES) to prevent self-DoS
    while (Buffer.byteLength(payload, 'utf8') > MAX_SAVE_PAYLOAD_BYTES) {
      const evictCandidates = this.state.boards
        .filter((b) => !b.pinned && b.id !== this.state.activeBoardId)
        .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
      if (evictCandidates.length === 0) {
        const err = new Error('任务板存储体积已超过安全上限，请先清理部分历史看板或缩减备注');
        err.isUserError = true;
        throw err;
      }
      const victimId = evictCandidates[0].id;
      this.state.boards = this.state.boards.filter((b) => b.id !== victimId);
      payload = JSON.stringify(this.state);
    }

    const tmpPath = path.join(
      this.dataDir,
      `boards.json.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
    );
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    hardenPermissions(tmpPath, 0o600);

    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        assertNotSymlink(this.filePath, 'boards.json');
        fs.renameSync(tmpPath, this.filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err && TRANSIENT_IO_CODES.has(err.code) && attempt < 5) {
          sleepSync(20 * (attempt + 1));
          continue;
        }
        break;
      }
    }

    if (lastErr) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw lastErr;
    }

    hardenPermissions(this.filePath, 0o600);
    try {
      const st = fs.statSync(this.filePath);
      this._lastMtimeMs = st.mtimeMs;
      this._lastCtimeMs = st.ctimeMs;
      this._lastSize = st.size;
      this._lastIno = st.ino;
    } catch {
      this._lastMtimeMs = -1;
      this._lastCtimeMs = -1;
      this._lastSize = -1;
      this._lastIno = -1;
    }
  }

  _findBoardExact(boardId, conversationId = null) {
    const bid = sanitizeIdentifier(boardId, MAX_ID_LEN);
    const cid = sanitizeIdentifier(conversationId, MAX_ID_LEN);
    if (bid) {
      const byId = this.state.boards.find((b) => b.id === bid);
      if (byId) return byId;
    }
    if (cid) {
      const byConv = this.state.boards.find((b) => b.conversationId === cid || b.id === cid);
      if (byConv) return byConv;
    }
    return null;
  }

  _findBoardOrFallback(boardId, conversationId = null) {
    const exact = this._findBoardExact(boardId, conversationId);
    if (exact) return exact;
    if (this.state.activeBoardId) {
      const active = this.state.boards.find((b) => b.id === this.state.activeBoardId);
      if (active) return active;
    }
    if (this.state.boards.length > 0) {
      return this._sortedBoards()[0];
    }
    return null;
  }

  _sortedBoards() {
    return [...this.state.boards].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  _findMatchingUndoIndex(scopeBoardId = null, allowGlobal = false) {
    const cleanScope = sanitizeIdentifier(scopeBoardId, MAX_ID_LEN);
    for (let i = this._undoStack.length - 1; i >= 0; i -= 1) {
      const u = this._undoStack[i];
      if (cleanScope && u.scopeBoardId === cleanScope) return i;
      if (allowGlobal && u.scopeBoardId === '*') return i;
      if (!cleanScope && allowGlobal) return i;
    }
    return -1;
  }

  _buildViewPayload(
    target,
    now,
    {
      lockBoardId = null,
      boardMissing = false,
      undoAvailableLabel = '',
      undoScopeBoardId = null,
      allowGlobalUndo = false,
      deletedBoardId = null,
      undoApplied = undefined,
      includeSearchBlob = true,
      maxBytes = 0,
    } = {}
  ) {
    this._pruneUndoStack(now);
    const sortedBoards = this._sortedBoards();
    const boardSummaries = sortedBoards.map((b) => {
      const stats = computeBoardStats(b, now);
      const summary = {
        id: b.id,
        title: b.title,
        summary: b.summary || '',
        workspace: b.workspace || '',
        conversationId: b.conversationId || '',
        pinned: Boolean(b.pinned),
        userModifiedPendingAck: Boolean(b.userModifiedPendingAck) || stats.pendingAiAckCount > 0,
        updatedAt: b.updatedAt,
        createdAt: b.createdAt,
        ...stats,
      };
      if (includeSearchBlob) {
        summary.searchBlob = buildSearchBlob(b);
      }
      return summary;
    });

    const activeBoard = target
      ? {
          id: target.id,
          title: target.title,
          summary: target.summary || '',
          workspace: target.workspace || '',
          conversationId: target.conversationId || '',
          pinned: Boolean(target.pinned),
          userModifiedPendingAck:
            Boolean(target.userModifiedPendingAck) ||
            target.items.some((i) => Boolean(i.pendingAiAck)),
          userChangeNotes: Array.isArray(target.userChangeNotes) ? target.userChangeNotes : [],
          createdAt: target.createdAt,
          updatedAt: target.updatedAt,
          collapsedGroups: sanitizeCollapsedGroups(target.collapsedGroups, target),
          stats: computeBoardStats(target, now),
          items: target.items,
        }
      : null;

    const effectiveUndoScope = undoScopeBoardId || activeBoard?.id || null;
    const undoIdx = this._findMatchingUndoIndex(effectiveUndoScope, allowGlobalUndo);
    const matchedUndo = undoIdx >= 0 ? this._undoStack[undoIdx] : null;
    const payload = {
      activeBoardId: activeBoard?.id || null,
      lockBoardId: lockBoardId || null,
      boardMissing,
      truncated: false,
      canUndo: Boolean(matchedUndo),
      lastUndoLabel: matchedUndo ? (undoAvailableLabel || matchedUndo.label || '') : '',
      lastUndoBoardId: matchedUndo ? matchedUndo.scopeBoardId : null,
      activeBoard,
      boards: boardSummaries,
      serverTime: now,
    };
    if (deletedBoardId) {
      payload.deletedBoardId = deletedBoardId;
    }
    if (undoApplied !== undefined) {
      payload.undoApplied = Boolean(undoApplied);
    }

    if (maxBytes > 0) {
      const byteLen = () => Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (byteLen() > maxBytes) {
        // Progressive bounded truncation to strictly respect Antigravity's trajectory payload cap
        payload.truncated = true;
        payload.boards = boardSummaries.slice(0, 12).map(({ searchBlob: _s, summary: _sum, ...rest }) => rest);
        if (payload.activeBoard) {
          payload.activeBoard = {
            ...payload.activeBoard,
            items: payload.activeBoard.items.map((it) => ({
              id: it.id,
              title: it.title,
              group: it.group,
              status: it.status,
              note: it.note ? clipSafeText(it.note, 160, { multiline: true }) : '',
              files: Array.isArray(it.files) ? it.files.slice(0, 4) : [],
              source: it.source,
              pendingAiAck: it.pendingAiAck,
              createdAt: it.createdAt,
              updatedAt: it.updatedAt,
              startedAt: it.startedAt,
              completedAt: it.completedAt,
              elapsedMs: it.elapsedMs,
            })),
          };
        }
        // Step 2: strip note & files if still over budget
        if (byteLen() > maxBytes && payload.activeBoard) {
          payload.activeBoard = {
            ...payload.activeBoard,
            items: payload.activeBoard.items.map((it) => ({
              ...it,
              note: '',
              files: [],
            })),
          };
        }
        // Step 3: shrink boards list & activeBoard.items strictly until <= maxBytes
        if (byteLen() > maxBytes && payload.boards.length > 5) {
          payload.boards = payload.boards.slice(0, 5);
        }
        if (byteLen() > maxBytes && payload.activeBoard && payload.activeBoard.items.length > 0) {
          let lo = 0;
          let hi = payload.activeBoard.items.length;
          const allItems = payload.activeBoard.items;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            payload.activeBoard = { ...payload.activeBoard, items: allItems.slice(0, mid) };
            if (byteLen() <= maxBytes) lo = mid;
            else hi = mid - 1;
          }
          payload.activeBoard = { ...payload.activeBoard, items: allItems.slice(0, lo) };
        }
        while (byteLen() > maxBytes && payload.boards.length > 0) {
          payload.boards = payload.boards.slice(0, Math.floor(payload.boards.length / 2));
        }
      }
    }

    return payload;
  }

  consumeUserChangesForAi(boardId) {
    const cleanId = sanitizeIdentifier(boardId, MAX_ID_LEN);
    if (!cleanId) return [];
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const board = this._findBoardExact(cleanId);
      if (!board) return [];

      const alerts = [];
      if (Array.isArray(board.userChangeNotes) && board.userChangeNotes.length > 0) {
        alerts.push(...board.userChangeNotes);
      }
      const unackedManual = board.items.filter((i) => i.pendingAiAck && i.status !== 'done');
      for (const it of unackedManual) {
        const tag = `步骤「${it.title}」(id=${it.id}, 状态=${it.status}${it.group ? `, 阶段=${it.group}` : ''})`;
        if (!alerts.some((a) => a.includes(`id=${it.id}`))) {
          alerts.push(tag);
        }
      }

      const hadPending =
        board.userModifiedPendingAck ||
        (board.userChangeNotes && board.userChangeNotes.length > 0) ||
        board.items.some((i) => i.pendingAiAck);

      if (hadPending) {
        board.userModifiedPendingAck = false;
        board.userChangeNotes = [];
        for (const it of board.items) {
          if (it.pendingAiAck) it.pendingAiAck = false;
        }
        this._save();
      }
      return alerts;
    });
  }

  getView(
    boardId = null,
    now = Date.now(),
    {
      conversationId = null,
      strict = false,
      emptyEntrypoint = false,
      allowGlobalUndo = false,
      includeSearchBlob = true,
      maxBytes = 0,
    } = {}
  ) {
    this.state = this._load();
    const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
    const cleanCid = sanitizeIdentifier(conversationId, MAX_ID_LEN);

    if (emptyEntrypoint) {
      // Never leak another conversation's full board payload into an unbound trajectory
      return this._buildViewPayload(null, now, {
        lockBoardId: null,
        boardMissing: false,
        allowGlobalUndo,
        includeSearchBlob,
        maxBytes,
      });
    }

    const explicitKey = cleanBid || cleanCid;
    if (explicitKey) {
      const exact = this._findBoardExact(cleanBid, cleanCid);
      if (exact) {
        return this._buildViewPayload(exact, now, {
          lockBoardId: exact.id,
          boardMissing: false,
          allowGlobalUndo,
          includeSearchBlob,
          maxBytes,
        });
      }
      if (strict) {
        return this._buildViewPayload(null, now, {
          lockBoardId: null,
          boardMissing: true,
          allowGlobalUndo,
          includeSearchBlob,
          maxBytes,
        });
      }
    }

    const fallback = this._findBoardOrFallback(null, null);
    return this._buildViewPayload(fallback, now, {
      lockBoardId: null,
      boardMissing: false,
      allowGlobalUndo,
      includeSearchBlob,
      maxBytes,
    });
  }

  setBoard(
    { boardId, conversationId, workspace, title, summary, items = [], replaceItems = true },
    now = Date.now(),
    viewOpts = {}
  ) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanConv = sanitizeIdentifier(conversationId, MAX_ID_LEN);
      const cleanWs = workspace !== undefined ? clipSafeText(workspace, MAX_WORKSPACE_LEN) : undefined;
      const cleanId = sanitizeIdentifier(boardId, MAX_ID_LEN) || cleanConv;

      let board = cleanId ? this._findBoardExact(cleanId, cleanConv) : null;

      if (!board) {
        const newId = cleanId || makeId('board');
        board = {
          id: newId,
          title: clipSafeText(title || '未命名任务板', MAX_TITLE_LEN) || '未命名任务板',
          summary: clipSafeText(summary || '', MAX_SUMMARY_LEN),
          workspace: cleanWs || '',
          conversationId: cleanConv || '',
          pinned: false,
          userModifiedPendingAck: false,
          userChangeNotes: [],
          createdAt: now,
          updatedAt: now,
          collapsedGroups: [],
          items: [],
        };
        this.state.boards.unshift(board);
      } else {
        if (title !== undefined && clipSafeText(title, MAX_TITLE_LEN)) {
          board.title = clipSafeText(title, MAX_TITLE_LEN);
        }
        if (summary !== undefined) {
          board.summary = clipSafeText(summary, MAX_SUMMARY_LEN);
        }
        if (cleanWs !== undefined && cleanWs) {
          board.workspace = cleanWs;
        }
        if (cleanConv) {
          board.conversationId = cleanConv;
        }
      }

      const existingItems = [...board.items];
      const existingMap = new Map(existingItems.map((it) => [it.id, it]));
      const incomingList = Array.isArray(items) ? items.slice(0, MAX_ITEMS_PER_BOARD) : [];

      if (replaceItems) {
        const seen = new Set();
        const nextItems = [];
        for (let i = 0; i < incomingList.length; i += 1) {
          const raw = incomingList[i] || {};
          const fallbackId = sanitizeIdentifier(raw.id, MAX_ID_LEN) || `step-${i + 1}`;
          const prev = existingMap.get(fallbackId) || null;
          const item = createNormalizedItem({ ...raw, id: fallbackId }, now, prev);
          if (!seen.has(item.id)) {
            seen.add(item.id);
            nextItems.push(item);
          }
        }
        // Protect unfinished user-added steps from being wiped out by AI set_board
        for (const oldItem of existingItems) {
          if (oldItem.source === 'user' && oldItem.status !== 'done' && !seen.has(oldItem.id)) {
            if (nextItems.length >= MAX_ITEMS_PER_BOARD) break;
            seen.add(oldItem.id);
            const preserved = { ...oldItem, pendingAiAck: true };
            const groupLastIdx = nextItems.map((x) => x.group).lastIndexOf(preserved.group);
            if (groupLastIdx >= 0) {
              nextItems.splice(groupLastIdx + 1, 0, preserved);
            } else {
              nextItems.push(preserved);
            }
          }
        }
        board.items = nextItems;
      } else {
        for (const raw of incomingList) {
          if (!raw) continue;
          const id = sanitizeIdentifier(raw.id, MAX_ID_LEN) || makeId('item');
          const idx = board.items.findIndex((x) => x.id === id);
          if (idx >= 0) {
            board.items[idx] = createNormalizedItem({ ...raw, id }, now, board.items[idx]);
          } else if (board.items.length < MAX_ITEMS_PER_BOARD) {
            board.items.push(createNormalizedItem({ ...raw, id }, now, null));
          }
        }
      }

      board.collapsedGroups = sanitizeCollapsedGroups(board.collapsedGroups, board);
      board.updatedAt = now;
      this.state.activeBoardId = board.id;
      this._save(now);
      return this._buildViewPayload(board, now, { lockBoardId: board.id, ...viewOpts });
    });
  }

  upsertItems(
    { boardId, conversationId, workspace, title, summary, updates = [] },
    now = Date.now(),
    viewOpts = {}
  ) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanConv = sanitizeIdentifier(conversationId, MAX_ID_LEN);
      const cleanWs = workspace !== undefined ? clipSafeText(workspace, MAX_WORKSPACE_LEN) : undefined;
      const explicitId = sanitizeIdentifier(boardId, MAX_ID_LEN) || cleanConv;

      // Never silently fallback-mutate another conversation's board when no boardId/conversationId is given
      let board = explicitId ? this._findBoardExact(explicitId, cleanConv) : null;

      if (!board) {
        const newId = explicitId || makeId('board');
        board = {
          id: newId,
          title: clipSafeText(title || '当前任务进度', MAX_TITLE_LEN) || '当前任务进度',
          summary: clipSafeText(summary || '', MAX_SUMMARY_LEN),
          workspace: cleanWs || '',
          conversationId: cleanConv || '',
          pinned: false,
          userModifiedPendingAck: false,
          userChangeNotes: [],
          createdAt: now,
          updatedAt: now,
          collapsedGroups: [],
          items: [],
        };
        this.state.boards.unshift(board);
      } else {
        if (title !== undefined && clipSafeText(title, MAX_TITLE_LEN)) {
          board.title = clipSafeText(title, MAX_TITLE_LEN);
        }
        if (summary !== undefined) {
          board.summary = clipSafeText(summary, MAX_SUMMARY_LEN);
        }
        if (cleanWs !== undefined && cleanWs) {
          board.workspace = cleanWs;
        }
        if (cleanConv) {
          board.conversationId = cleanConv;
        }
      }

      const boundedUpdates = Array.isArray(updates) ? updates.slice(0, MAX_ITEMS_PER_BOARD) : [];
      for (const raw of boundedUpdates) {
        if (!raw) continue;
        const id = sanitizeIdentifier(raw.id, MAX_ID_LEN) || makeId('item');
        const idx = board.items.findIndex((x) => x.id === id);
        if (idx >= 0) {
          board.items[idx] = createNormalizedItem({ ...raw, id }, now, board.items[idx]);
        } else if (board.items.length < MAX_ITEMS_PER_BOARD) {
          board.items.push(createNormalizedItem({ ...raw, id }, now, null));
        }
      }

      board.collapsedGroups = sanitizeCollapsedGroups(board.collapsedGroups, board);
      board.updatedAt = now;
      this.state.activeBoardId = board.id;
      this._save(now);
      return this._buildViewPayload(board, now, { lockBoardId: board.id, ...viewOpts });
    });
  }

  addItem(
    { boardId, title, group, note, status = 'pending', files, position = 'end' },
    now = Date.now()
  ) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanTitle = clipSafeText(title, MAX_TITLE_LEN);
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      if (!cleanTitle) {
        const err = new Error('步骤标题不能为空');
        err.isUserError = true;
        throw err;
      }

      // Never fallback into another conversation's board when boardId is omitted — create an isolated manual board
      let board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        const newId = cleanBid || makeId('board');
        const cleanGroup = sanitizeGroupName(group || '', MAX_GROUP_LEN);
        const item = createNormalizedItem(
          { id: makeId('manual'), title: cleanTitle, group: cleanGroup, note, status, files },
          now,
          null,
          { sourceOverride: 'user', markPendingAck: true }
        );
        board = {
          id: newId,
          title: '手动待办清单',
          summary: '',
          workspace: '',
          conversationId: cleanBid || '',
          pinned: false,
          userModifiedPendingAck: true,
          userChangeNotes: [],
          createdAt: now,
          updatedAt: now,
          collapsedGroups: [],
          items: [item],
        };
        appendUserChangeNote(board, `新增步骤「${cleanTitle}」`);
        this.state.boards.unshift(board);
        this.state.activeBoardId = board.id;
        this._save(now);
        return this._buildViewPayload(board, now, { lockBoardId: board.id });
      }

      if (board.items.length >= MAX_ITEMS_PER_BOARD) {
        const err = new Error(`单个任务板最多支持 ${MAX_ITEMS_PER_BOARD} 个步骤`);
        err.isUserError = true;
        throw err;
      }

      const cleanGroup = sanitizeGroupName(group || '', MAX_GROUP_LEN);
      const item = createNormalizedItem(
        { id: makeId('manual'), title: cleanTitle, group: cleanGroup, note, status, files },
        now,
        null,
        { sourceOverride: 'user', markPendingAck: true }
      );

      if (position === 'start') {
        const firstIdx = board.items.findIndex((x) => (x.group || '') === cleanGroup);
        if (firstIdx >= 0) {
          board.items.splice(firstIdx, 0, item);
        } else {
          board.items.unshift(item);
        }
      } else {
        const lastIdx = board.items.map((x) => x.group || '').lastIndexOf(cleanGroup);
        if (lastIdx >= 0) {
          board.items.splice(lastIdx + 1, 0, item);
        } else {
          board.items.push(item);
        }
      }
      appendUserChangeNote(board, `新增步骤「${cleanTitle}」${cleanGroup ? `（${cleanGroup}）` : ''}`);
      board.updatedAt = now;
      this._save(now);
      return this._buildViewPayload(board, now, { lockBoardId: board.id });
    });
  }

  updateItem({ boardId, itemId, title, group, note, status, files }, now = Date.now()) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true });
      }
      const idx = board.items.findIndex((x) => x.id === itemId);
      if (idx < 0) return this._buildViewPayload(board, now, { lockBoardId: board.id });

      const prev = board.items[idx];
      if (title !== undefined && !clipSafeText(title, MAX_TITLE_LEN)) {
        const err = new Error('步骤标题不能为空');
        err.isUserError = true;
        throw err;
      }
      const next = createNormalizedItem(
        {
          id: prev.id,
          title: title !== undefined ? title : prev.title,
          group: group !== undefined ? group : prev.group,
          note: note !== undefined ? note : prev.note,
          status: status !== undefined ? status : prev.status,
          files: files !== undefined ? files : prev.files,
        },
        now,
        prev,
        { markPendingAck: true }
      );
      board.items[idx] = next;
      board.collapsedGroups = sanitizeCollapsedGroups(board.collapsedGroups, board);
      appendUserChangeNote(board, `修改步骤「${next.title}」(id=${next.id})`);
      board.updatedAt = now;
      this._save(now);
      return this._buildViewPayload(board, now, { lockBoardId: board.id });
    });
  }

  reorderItem({ boardId, itemId, direction, targetItemId, placement = 'before', targetGroup }, now = Date.now()) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true });
      }
      const fromIdx = board.items.findIndex((x) => x.id === itemId);
      if (fromIdx < 0) return this._buildViewPayload(board, now, { lockBoardId: board.id });

      const item = board.items[fromIdx];
      let moved = false;

      if (direction === 'up' || direction === 'down') {
        const sameGroupIndices = [];
        for (let i = 0; i < board.items.length; i += 1) {
          if ((board.items[i].group || '') === (item.group || '')) {
            sameGroupIndices.push(i);
          }
        }
        const posInGroup = sameGroupIndices.indexOf(fromIdx);
        const swapPos = direction === 'up' ? posInGroup - 1 : posInGroup + 1;
        if (swapPos >= 0 && swapPos < sameGroupIndices.length) {
          const otherIdx = sameGroupIndices[swapPos];
          const tmp = board.items[otherIdx];
          board.items[otherIdx] = board.items[fromIdx];
          board.items[fromIdx] = tmp;
          moved = true;
        }
      } else if (targetItemId && targetItemId !== itemId) {
        const [removed] = board.items.splice(fromIdx, 1);
        const tIdx = board.items.findIndex((x) => x.id === targetItemId);
        if (tIdx >= 0) {
          removed.group = board.items[tIdx].group || '';
          const insertIdx = placement === 'after' ? tIdx + 1 : tIdx;
          board.items.splice(insertIdx, 0, removed);
          moved = true;
        } else {
          board.items.splice(fromIdx, 0, removed);
        }
      } else if (targetGroup !== undefined) {
        const cleanGroup =
          targetGroup === '__default__' || targetGroup === '__ungrouped__'
            ? ''
            : sanitizeGroupName(targetGroup, MAX_GROUP_LEN);
        const [removed] = board.items.splice(fromIdx, 1);
        removed.group = cleanGroup;
        const lastInTarget = board.items.map((x) => x.group || '').lastIndexOf(cleanGroup);
        if (lastInTarget >= 0) {
          board.items.splice(lastInTarget + 1, 0, removed);
        } else {
          board.items.push(removed);
        }
        moved = true;
      }

      if (moved) {
        item.pendingAiAck = true;
        item.updatedAt = now;
        board.collapsedGroups = sanitizeCollapsedGroups(board.collapsedGroups, board);
        appendUserChangeNote(board, `调整了步骤「${item.title}」(id=${item.id})的顺序`);
        board.updatedAt = now;
        this._save(now);
      }
      return this._buildViewPayload(board, now, { lockBoardId: board.id });
    });
  }

  deleteItem({ boardId, itemId }, now = Date.now()) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true });
      }
      const target = board.items.find((x) => x.id === itemId);
      if (!target) return this._buildViewPayload(board, now, { lockBoardId: board.id });

      const label = `已删除步骤「${clipSafeText(target.title, 24)}」`;
      this._pushUndo(
        { kind: 'board', scopeBoardId: board.id, label, boardId: board.id, boardSnap: cloneBoard(board) },
        now
      );
      board.items = board.items.filter((x) => x.id !== itemId);
      board.collapsedGroups = sanitizeCollapsedGroups(board.collapsedGroups, board);
      appendUserChangeNote(board, `删除步骤「${target.title}」(id=${target.id})`);
      board.updatedAt = now;
      this._save(now);
      return this._buildViewPayload(board, now, {
        lockBoardId: board.id,
        undoAvailableLabel: label,
        undoScopeBoardId: board.id,
      });
    });
  }

  toggleItemStatus({ boardId, itemId, status }, now = Date.now()) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true });
      }
      const item = board.items.find((x) => x.id === itemId);
      if (!item) return this._buildViewPayload(board, now, { lockBoardId: board.id });

      let nextStatus = status;
      if (!nextStatus) {
        if (item.status === 'pending') nextStatus = 'in_progress';
        else if (item.status === 'in_progress') nextStatus = 'done';
        else if (item.status === 'done') nextStatus = 'pending';
        else nextStatus = 'in_progress';
      }
      const prevStatus = item.status;
      applyStatusTransition(item, nextStatus, now);
      if (item.status !== prevStatus) {
        item.pendingAiAck = true;
        appendUserChangeNote(board, `将步骤「${item.title}」(id=${item.id})状态改为 ${item.status}`);
      }
      board.updatedAt = now;
      this._save(now);
      return this._buildViewPayload(board, now, { lockBoardId: board.id });
    });
  }

  toggleGroupCollapsed({ boardId, group }, now = Date.now()) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true });
      }
      const validKeys = validGroupKeysForBoard(board);
      const key = clipSafeText(group || '__default__', MAX_GROUP_LEN);
      if (!validKeys.has(key)) {
        return this._buildViewPayload(board, now, { lockBoardId: board.id });
      }
      const set = new Set(sanitizeCollapsedGroups(board.collapsedGroups, board));
      if (set.has(key)) set.delete(key);
      else if (set.size < MAX_COLLAPSED_GROUPS) set.add(key);
      board.collapsedGroups = [...set];
      this._save(now);
      return this._buildViewPayload(board, now, { lockBoardId: board.id });
    });
  }

  collapseCompletedGroups({ boardId } = {}, now = Date.now()) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true });
      }

      const hasNamed = board.items.some((i) => i.group && i.group.trim().length > 0);
      const groupMap = new Map();
      for (const item of board.items) {
        const k = !hasNamed ? '__default__' : ((item.group || '').trim() || '__ungrouped__');
        if (!groupMap.has(k)) groupMap.set(k, []);
        groupMap.get(k).push(item);
      }

      const completedKeys = [];
      for (const [k, list] of groupMap.entries()) {
        if (list.length > 0 && list.every((i) => i.status === 'done')) {
          completedKeys.push(k);
        }
      }
      if (completedKeys.length === 0) {
        return this._buildViewPayload(board, now, { lockBoardId: board.id });
      }

      const set = new Set(sanitizeCollapsedGroups(board.collapsedGroups, board));
      const allAlreadyCollapsed = completedKeys.every((k) => set.has(k));
      if (allAlreadyCollapsed) {
        for (const k of completedKeys) set.delete(k);
      } else {
        for (const k of completedKeys) {
          if (set.size < MAX_COLLAPSED_GROUPS) set.add(k);
        }
      }
      board.collapsedGroups = [...set];
      this._save(now);
      return this._buildViewPayload(board, now, { lockBoardId: board.id });
    });
  }

  togglePinBoard({ boardId }, now = Date.now()) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true });
      }
      board.pinned = !board.pinned;
      this._save(now);
      return this._buildViewPayload(board, now, { lockBoardId: board.id });
    });
  }

  clearDone({ boardId } = {}, now = Date.now(), viewOpts = {}) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true, ...viewOpts });
      }
      const doneCnt = board.items.filter((x) => x.status === 'done').length;
      if (doneCnt > 0) {
        const label = `已清空 ${doneCnt} 条已完成步骤`;
        this._pushUndo(
          { kind: 'board', scopeBoardId: board.id, label, boardId: board.id, boardSnap: cloneBoard(board) },
          now
        );
        board.items = board.items.filter((x) => x.status !== 'done');
        board.collapsedGroups = sanitizeCollapsedGroups(board.collapsedGroups, board);
        appendUserChangeNote(board, `清空了 ${doneCnt} 条已完成步骤`);
        board.updatedAt = now;
        this._save(now);
        return this._buildViewPayload(board, now, {
          lockBoardId: board.id,
          undoAvailableLabel: label,
          undoScopeBoardId: board.id,
          ...viewOpts,
        });
      }
      return this._buildViewPayload(board, now, { lockBoardId: board.id, ...viewOpts });
    });
  }

  clearCompletedBoards({ keepBoardId = null } = {}, now = Date.now()) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const removedBoards = [];
      const keptBoards = [];
      for (const b of this.state.boards) {
        const st = computeBoardStats(b, now);
        // Protect pinned boards consistently with 30-day TTL policy
        if (!b.pinned && st.total > 0 && st.done === st.total) {
          removedBoards.push(cloneBoard(b));
        } else {
          keptBoards.push(b);
        }
      }

      let label = '';
      if (removedBoards.length > 0) {
        label = `已清理 ${removedBoards.length} 个已完成旧板`;
        this._pushUndo(
          {
            kind: 'deleted_boards',
            scopeBoardId: '*',
            label,
            boardsSnap: removedBoards,
            prevActiveBoardId: this.state.activeBoardId,
          },
          now
        );
        this.state.boards = keptBoards;
        if (!this.state.boards.some((b) => b.id === this.state.activeBoardId)) {
          const sorted = this._sortedBoards();
          this.state.activeBoardId = sorted[0]?.id || null;
        }
        this._save(now);
      }
      const target =
        (keepBoardId && this._findBoardExact(keepBoardId)) ||
        this._findBoardOrFallback(this.state.activeBoardId);
      return this._buildViewPayload(target, now, {
        lockBoardId: target ? target.id : null,
        undoAvailableLabel: label,
        undoScopeBoardId: '*',
        allowGlobalUndo: true,
      });
    });
  }

  selectBoard({ boardId }, now = Date.now(), viewOpts = {}) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const board = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!board) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true, ...viewOpts });
      }
      this.state.activeBoardId = board.id;
      this._save(now);
      return this._buildViewPayload(board, now, { lockBoardId: board.id, ...viewOpts });
    });
  }

  deleteBoard({ boardId } = {}, now = Date.now(), viewOpts = {}) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      // Never fallback-delete another conversation's board when boardId is missing or unmatched
      const target = cleanBid ? this._findBoardExact(cleanBid) : null;
      if (!target) {
        return this._buildViewPayload(null, now, { lockBoardId: null, boardMissing: true, ...viewOpts });
      }
      const label = `已删除看板「${clipSafeText(target.title, 20)}」`;
      this._pushUndo(
        {
          kind: 'deleted_boards',
          scopeBoardId: target.id,
          label,
          boardsSnap: [cloneBoard(target)],
          prevActiveBoardId: this.state.activeBoardId,
        },
        now
      );
      this.state.boards = this.state.boards.filter((b) => b.id !== target.id);
      if (this.state.activeBoardId === target.id) {
        const sorted = this._sortedBoards();
        this.state.activeBoardId = sorted[0]?.id || null;
      }
      this._save(now);
      // Never return another conversation's full board or lockBoardId after deleting a board
      return this._buildViewPayload(null, now, {
        lockBoardId: null,
        undoAvailableLabel: label,
        undoScopeBoardId: target.id,
        deletedBoardId: target.id,
        ...viewOpts,
      });
    });
  }

  undoLast({ boardId = null, allowGlobal = false } = {}, now = Date.now()) {
    return this._withFileLock(() => {
      this.state = this._load(true, { holdingLock: true });
      this._pruneUndoStack(now);
      const cleanBid = sanitizeIdentifier(boardId, MAX_ID_LEN);
      const matchIdx = this._findMatchingUndoIndex(cleanBid || null, Boolean(allowGlobal));
      if (matchIdx < 0) {
        const cur = cleanBid ? this._findBoardExact(cleanBid) : null;
        return this._buildViewPayload(cur, now, {
          lockBoardId: cur ? cur.id : null,
          undoApplied: false,
          allowGlobalUndo: Boolean(allowGlobal),
        });
      }

      const [entry] = this._undoStack.splice(matchIdx, 1);

      // Scoped restoration: never clobber concurrent writes on unrelated boards
      let restoredPrimaryId = null;
      if (entry.kind === 'board' && entry.boardSnap) {
        const restored = this._normalizeBoard(entry.boardSnap, now);
        const idx = this.state.boards.findIndex((b) => b.id === restored.id);
        if (idx >= 0) this.state.boards[idx] = restored;
        else this.state.boards.unshift(restored);
        this.state.activeBoardId = restored.id;
        restoredPrimaryId = restored.id;
      } else if (entry.kind === 'deleted_boards' && Array.isArray(entry.boardsSnap)) {
        for (const snap of entry.boardsSnap) {
          const restored = this._normalizeBoard(snap, now);
          if (!this.state.boards.some((b) => b.id === restored.id)) {
            this.state.boards.unshift(restored);
          }
          if (!restoredPrimaryId) restoredPrimaryId = restored.id;
        }
        if (entry.prevActiveBoardId && this.state.boards.some((b) => b.id === entry.prevActiveBoardId)) {
          this.state.activeBoardId = entry.prevActiveBoardId;
        } else if (restoredPrimaryId) {
          this.state.activeBoardId = restoredPrimaryId;
        }
      }

      this._save(now);
      const target =
        (cleanBid && this._findBoardExact(cleanBid)) ||
        (restoredPrimaryId && this._findBoardExact(restoredPrimaryId)) ||
        this._findBoardOrFallback(this.state.activeBoardId);
      return this._buildViewPayload(target, now, {
        lockBoardId: target ? target.id : null,
        undoApplied: true,
        allowGlobalUndo: Boolean(allowGlobal),
      });
    });
  }
}

export const TRAJECTORY_MAX_BYTES = DEFAULT_TRAJECTORY_MAX_BYTES;
export { RESERVED_KEYS };

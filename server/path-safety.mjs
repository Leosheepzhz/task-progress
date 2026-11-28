/**
 * Shared pure safety, sanitization, and cross-platform local file URI utilities.
 * Zero Node-only imports so both server and browser UI bundles share identical rules.
 */

export const VALID_STATUSES = new Set(['pending', 'in_progress', 'done', 'blocked']);

export const RESERVED_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__default__',
  '__ungrouped__',
  '__all__',
]);

const BIDI_AND_NUL_GLOBAL_RE = /[\u0000\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;
const CTRL_INLINE_GLOBAL_RE = /[\u0001-\u001F\u007F-\u009F]/g;
const CTRL_MULTILINE_GLOBAL_RE = /[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// Stateless (non-global) regex for fail-closed validation checks
const HAS_UNSAFE_INLINE_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;
const WIN_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

export function stripUnsafeChars(val, { multiline = false } = {}) {
  if (val == null) return '';
  let s = String(val).replace(BIDI_AND_NUL_GLOBAL_RE, '');
  s = s.replace(multiline ? CTRL_MULTILINE_GLOBAL_RE : CTRL_INLINE_GLOBAL_RE, '');
  return s;
}

export function clipSafeText(val, maxLen, { multiline = false } = {}) {
  const s = stripUnsafeChars(val, { multiline }).trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)) + '…';
}

export function sanitizeIdentifier(val, maxLen = 96) {
  if (val == null) return '';
  const raw = String(val);
  if (HAS_UNSAFE_INLINE_RE.test(raw)) return '';
  const s = raw.trim();
  if (!s || s.length > maxLen) return '';
  if (RESERVED_KEYS.has(s.toLowerCase())) return '';
  if (!/^[A-Za-z0-9._:@/-]{1,96}$/.test(s)) return '';
  return s;
}

export function sanitizeGroupName(val, maxLen = 80) {
  const s = clipSafeText(val, maxLen, { multiline: false });
  if (!s) return '';
  if (RESERVED_KEYS.has(s.toLowerCase())) return '';
  return s;
}

export function safeStatus(status, fallback = 'pending') {
  return typeof status === 'string' && VALID_STATUSES.has(status) ? status : fallback;
}

export function safeInt(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function clampPercent(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function hasTraversalSegment(segments) {
  for (const seg of segments) {
    if (!seg) continue;
    let cur = seg;
    for (let round = 0; round < 4; round += 1) {
      const trimmed = cur.trim();
      if (trimmed === '.' || trimmed === '..') return true;
      if (cur.includes('/') || cur.includes('\\') || cur.includes('\0')) return true;
      if (HAS_UNSAFE_INLINE_RE.test(cur)) return true;
      const next = decodeURIComponentSafe(cur);
      if (next === cur) break;
      cur = next;
    }
    const finalTrim = cur.trim();
    if (finalTrim === '.' || finalTrim === '..' || cur.includes('/') || cur.includes('\\') || cur.includes('\0')) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly validate and normalize a local absolute filesystem path (Windows drive or POSIX absolute).
 * Rejects UNC/SMB paths (`\\host\share`, `//host/share`), Windows device paths (`\\.\`, `\\?\`, CON/NUL/...),
 * drive-relative/pipe forms (`C:foo`, `file:///C:../`, `file:///C|/...`), remote schemes,
 * multi-encoded traversal (`..`, `%2e%2e`, `%252e%252e`), query/fragment (`?`, `#`), `<`/`>`,
 * and control/BiDi/line-separator characters.
 *
 * Returns canonical local path string, or '' if rejected.
 */
export function sanitizeLocalFilePath(raw, maxLen = 260) {
  if (typeof raw !== 'string') return '';
  if (HAS_UNSAFE_INLINE_RE.test(raw)) return '';

  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return '';

  let candidate = trimmed;

  // Handle file:// URIs strictly: only allow empty-host file:/// URIs
  if (/^file:/i.test(candidate)) {
    if (!/^file:\/\/\//i.test(candidate)) return '';
    // Reject file:////host/... (UNC via extra slashes)
    if (/^file:\/\/\/\/+/i.test(candidate)) return '';
    if (candidate.includes('?') || candidate.includes('#') || candidate.includes('|')) return '';
    const rawUriPath = candidate.slice('file:///'.length);
    // Reject drive-relative or pipe drive forms like file:///C:../a, file:///C:foo, file:///C|/a
    if (/^[A-Za-z][:|]/.test(rawUriPath) && !/^[A-Za-z]:\//.test(rawUriPath)) return '';
    // Check raw path segments BEFORE new URL() collapses dot-segments
    if (hasTraversalSegment(rawUriPath.split(/[\\/]/))) return '';

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return '';
    }
    if (parsed.protocol !== 'file:' || parsed.hostname !== '' || parsed.search || parsed.hash) {
      return '';
    }
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return '';
    }
    if (HAS_UNSAFE_INLINE_RE.test(decodedPath)) return '';
    // Reject drive-relative forms masquerading as POSIX root (e.g. /C:../Windows/win.ini)
    if (/^\/[A-Za-z][:|]/.test(decodedPath) && !/^\/[A-Za-z]:\//.test(decodedPath)) return '';
    if (/^\/[A-Za-z]:\//.test(decodedPath)) {
      candidate = decodedPath.slice(1);
    } else if (decodedPath.startsWith('/') && !decodedPath.startsWith('//')) {
      candidate = decodedPath;
    } else {
      return '';
    }
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)) {
    // Allow Windows drive letters like C:\ or C:/, reject all other schemes & drive-relative C:foo
    if (!/^[A-Za-z]:[\\/]/.test(candidate)) return '';
  }

  // Reject UNC paths (\\host\share or //host/share), Windows device paths (\\.\, \\?\),
  // query/fragment smuggling, and XML/HTML angle brackets
  if (candidate.startsWith('\\\\') || candidate.startsWith('//')) return '';
  if (/[?#<>]/.test(candidate)) return '';

  const normalized = candidate.replace(/\\/g, '/');

  // Windows local absolute path: C:/dir/file
  if (/^[A-Za-z]:\//.test(normalized)) {
    const rest = normalized.slice(3);
    if (!rest || rest.startsWith('/')) return '';
    const segments = rest.split('/');
    if (segments.some((s) => s === '') || hasTraversalSegment(segments)) return '';
    if (
      segments.some(
        (s) => /[<>:"|?*]/.test(s) || WIN_RESERVED_DEVICE_RE.test(s) || /[. ]$/.test(s)
      )
    ) {
      return '';
    }
    const drive = normalized.slice(0, 2).toUpperCase();
    const out = `${drive}/${segments.join('/')}`;
    return out.length <= maxLen ? out : '';
  }

  // POSIX local absolute path: /dir/file
  if (normalized.startsWith('/')) {
    if (normalized.startsWith('//')) return '';
    // Reject /C:../ or /C|/ forms masquerading as POSIX
    if (/^\/[A-Za-z][:|]/.test(normalized)) return '';
    const rest = normalized.slice(1);
    if (!rest) return '';
    const segments = rest.split('/');
    if (segments.some((s) => s === '') || hasTraversalSegment(segments)) return '';
    const out = `/${segments.join('/')}`;
    return out.length <= maxLen ? out : '';
  }

  return '';
}

/**
 * Convert a local path into a strictly validated empty-host `file:///` URI.
 * Returns '' for any invalid, remote, UNC, device, or traversal path.
 */
export function toSafeFileUri(rawPath) {
  const clean = sanitizeLocalFilePath(rawPath);
  if (!clean) return '';

  let uri = '';
  if (/^[A-Za-z]:\//.test(clean)) {
    const drive = clean.slice(0, 2);
    const encoded = clean
      .slice(3)
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    uri = `file:///${drive}/${encoded}`;
  } else if (clean.startsWith('/')) {
    const encoded = clean
      .slice(1)
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    uri = `file:///${encoded}`;
  } else {
    return '';
  }

  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'file:' || parsed.hostname !== '' || parsed.search || parsed.hash) {
      return '';
    }
    return parsed.href;
  } catch {
    return '';
  }
}

export function fileBasename(rawPath) {
  const clean = String(rawPath || '').replace(/^file:\/\/\/?/i, '').replace(/\\/g, '/');
  const parts = clean.split('/').filter(Boolean);
  return parts.length > 0 ? decodeURIComponentSafe(parts[parts.length - 1]) : String(rawPath || '');
}

/**
 * Generate display labels for a list of file paths; when basenames collide (e.g. two `index.mjs`),
 * include parent folder name for disambiguation (e.g. `ui/index.mjs`, `server/index.mjs`).
 */
export function formatFileChipLabels(paths) {
  const list = Array.isArray(paths) ? paths : [];
  const baseCounts = new Map();
  const parsed = list.map((p) => {
    const clean = String(p || '').replace(/^file:\/\/\/?/i, '').replace(/\\/g, '/');
    const parts = clean.split('/').filter(Boolean).map(decodeURIComponentSafe);
    const base = parts.length > 0 ? parts[parts.length - 1] : String(p || '');
    baseCounts.set(base.toLowerCase(), (baseCounts.get(base.toLowerCase()) || 0) + 1);
    return { path: p, parts, base };
  });

  return parsed.map(({ path: p, parts, base }) => {
    if ((baseCounts.get(base.toLowerCase()) || 0) > 1 && parts.length >= 2) {
      return { path: p, label: `${parts[parts.length - 2]}/${base}` };
    }
    return { path: p, label: base };
  });
}

const NOTE_PATH_EXTRACT_RE =
  /(?:^|[\s"'`([{\uFF08\u300C\u300E\u3010\u300A,;:\uFF1A\uFF0C\uFF1B\u3001<])([A-Za-z]:[\\/][^\s"'<>|*?`()[\]{}\uFF08\uFF09\u300C\u300D\u300E\u300F\u3010\u3011\u300A\u300B,\uFF0C;\uFF1B\u3001\u3002]+|file:\/\/\/[^\s"'<>`()[\]{}\uFF08\uFF09\u300C\u300D\u300E\u300F\u3010\u3011\u300A\u300B,\uFF0C;\uFF1B\u3001\u3002]+|\/(?:Users|home|opt|var|tmp|etc|srv|mnt|Volumes|workspace|workspaces|root|app|src)\/[^\s"'<>|*?`()[\]{}\uFF08\uFF09\u300C\u300D\u300E\u300F\u3010\u3011\u300A\u300B,\uFF0C;\uFF1B\u3001\u3002]+)/g;

/**
 * Extract safe local file paths from an item's `files` array and `note` text.
 * Supports Windows drive paths (including dot-folders like `.gemini` and multi-dot names like `foo.test.mjs`),
 * POSIX absolute paths, and empty-host `file:///` URIs with linear-time extraction.
 */
export function extractSafeItemFiles(item, maxFiles = 12) {
  const seen = new Set();
  const out = [];
  const push = (raw, requireExt = false) => {
    if (out.length >= maxFiles) return;
    const trimmed = String(raw || '')
      .trim()
      .replace(/[),.;:!?\]}>，。；、》」』】"']+$/, '');
    if (requireExt && !/^file:\/\/\//i.test(trimmed) && !/\.[A-Za-z0-9]{1,10}$/.test(trimmed)) {
      return;
    }
    const safe = sanitizeLocalFilePath(trimmed);
    if (!safe) return;
    const key = safe.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(safe);
  };

  if (Array.isArray(item?.files)) {
    for (const f of item.files) push(f, false);
  }

  const note = String(item?.note || '');
  NOTE_PATH_EXTRACT_RE.lastIndex = 0;
  let m;
  while ((m = NOTE_PATH_EXTRACT_RE.exec(note)) !== null) {
    if (m[1]) push(m[1], true);
    if (out.length >= maxFiles) break;
  }

  return out;
}

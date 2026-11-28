import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeIdentifier,
  sanitizeGroupName,
  safeStatus,
  safeInt,
  clampPercent,
  sanitizeLocalFilePath,
  toSafeFileUri,
  fileBasename,
  formatFileChipLabels,
  extractSafeItemFiles,
} from '../path-safety.mjs';

test('sanitizeIdentifier & sanitizeGroupName reject prototype pollution and unsafe chars', () => {
  assert.equal(sanitizeIdentifier('conv-123_abc:1/2'), 'conv-123_abc:1/2');
  assert.equal(sanitizeIdentifier('__proto__'), '');
  assert.equal(sanitizeIdentifier('constructor'), '');
  assert.equal(sanitizeIdentifier('prototype'), '');
  assert.equal(sanitizeIdentifier('__default__'), '');
  assert.equal(sanitizeIdentifier('bad id with spaces'), '');
  assert.equal(sanitizeIdentifier('bad\u0000id'), '');
  assert.equal(sanitizeIdentifier('bad\u202Eid'), '');
  assert.equal(sanitizeGroupName('阶段一：准备'), '阶段一：准备');
  assert.equal(sanitizeGroupName('__proto__'), '');
  assert.equal(sanitizeGroupName('__ungrouped__'), '');
});

test('safeStatus, safeInt, clampPercent coerce untrusted values safely', () => {
  assert.equal(safeStatus('done'), 'done');
  assert.equal(safeStatus('in_progress'), 'in_progress');
  assert.equal(safeStatus('"><script>alert(1)</script>'), 'pending');
  assert.equal(safeInt('42'), 42);
  assert.equal(safeInt(NaN, 5), 5);
  assert.equal(clampPercent(150), 100);
  assert.equal(clampPercent(-12), 0);
  assert.equal(clampPercent('abc'), 0);
});

test('sanitizeLocalFilePath accepts valid Windows, POSIX, and empty-host file:/// paths', () => {
  assert.equal(sanitizeLocalFilePath('C:\\work\\my-app\\src\\index.mjs'), 'C:/work/my-app/src/index.mjs');
  assert.equal(sanitizeLocalFilePath('d:/repo/docs/guide.md'), 'D:/repo/docs/guide.md');
  assert.equal(sanitizeLocalFilePath('C:\\Users\\alice\\.gemini\\config\\index.mjs'), 'C:/Users/alice/.gemini/config/index.mjs');
  assert.equal(sanitizeLocalFilePath('/Users/alice/projects/app/main.ts'), '/Users/alice/projects/app/main.ts');
  assert.equal(
    sanitizeLocalFilePath('file:///C:/work/my%20app/readme.md'),
    'C:/work/my app/readme.md'
  );
  assert.equal(
    sanitizeLocalFilePath('file:///Users/alice/notes/plan.md'),
    '/Users/alice/notes/plan.md'
  );
});

test('sanitizeLocalFilePath blocks UNC, drive-relative, reserved names, multi-encoded traversal, angle brackets, and BiDi', () => {
  const malicious = [
    '\\\\evil.example\\share\\leak.txt',
    '//evil.example/share/leak.txt',
    'file://evil.example/share/leak.txt',
    'file:////evil.example/share/leak.txt',
    'file:///C:../Windows/win.ini',
    'file:///C:..\\Windows\\win.ini',
    'file:///C:foo',
    'file:///C|/Windows/System32/cmd.exe',
    '/C:../Windows/win.ini',
    'C:relative/file.txt',
    '\\\\.\\PhysicalDrive0',
    '\\\\?\\C:\\Windows\\System32\\cmd.exe',
    'C:\\work\\CON',
    'C:\\work\\NUL.txt',
    'C:\\work\\COM1',
    'C:\\work\\AUX.md',
    'C:\\work\\foo.',
    'C:\\work\\...',
    'C:\\work\\..\\..\\Windows\\win.ini',
    '/Users/alice/../etc/passwd',
    'file:///Users/alice/%2e%2e/etc/passwd',
    '/Users/alice/%252e%252e/etc/passwd',
    'file:///Users/alice/%25252e%25252e/etc/passwd',
    '/tmp/</task_data>',
    'file:///C:/work/a.txt?foo=bar',
    'file:///C:/work/a.txt#hash',
    'C:\\work\\file.txt?q=1',
    'C:\\work\\file.txt#frag',
    'javascript:alert(1)',
    'http://example.com/a.js',
    'https://example.com/a.js',
    'smb://10.0.0.1/share/a.txt',
    'data:text/html,<script>alert(1)</script>',
    'relative/path/file.txt',
    'C:\\work\\bad\u0000name.txt',
    'C:\\work\\spoof\u202Etxt.exe',
    'C:\\work\\bidi\u061Cfile.txt',
    'C:\\work\\lrm\u200Efile.txt',
    '/Users/alice/sep\u2028file.txt',
    '/Users/alice/c1\u0085file.txt',
    '/Users/alice/bad\nline.txt',
  ];
  for (const p of malicious) {
    assert.equal(sanitizeLocalFilePath(p), '', `Expected rejection for: ${JSON.stringify(p)}`);
    assert.equal(toSafeFileUri(p), '', `Expected empty URI for: ${JSON.stringify(p)}`);
  }
});

test('toSafeFileUri produces valid empty-host file:/// URIs with proper encoding', () => {
  assert.equal(
    toSafeFileUri('C:\\work\\my app\\文档.md'),
    'file:///C:/work/my%20app/%E6%96%87%E6%A1%A3.md'
  );
  assert.equal(
    toSafeFileUri('/Users/alice/my app/index.ts'),
    'file:///Users/alice/my%20app/index.ts'
  );
  const parsed = new URL(toSafeFileUri('C:\\work\\a.js'));
  assert.equal(parsed.protocol, 'file:');
  assert.equal(parsed.hostname, '');
});

test('formatFileChipLabels disambiguates colliding basenames with parent folder', () => {
  assert.equal(fileBasename('C:\\work\\src\\index.mjs'), 'index.mjs');
  const labels = formatFileChipLabels([
    '/Users/alice/app/server/index.mjs',
    '/Users/alice/app/ui/index.mjs',
    '/Users/alice/app/README.md',
  ]);
  assert.deepEqual(labels, [
    { path: '/Users/alice/app/server/index.mjs', label: 'server/index.mjs' },
    { path: '/Users/alice/app/ui/index.mjs', label: 'ui/index.mjs' },
    { path: '/Users/alice/app/README.md', label: 'README.md' },
  ]);
});

test('extractSafeItemFiles handles dot-folders, multi-dot names, Chinese colons, brackets, URL boundaries, and avoids ReDoS', () => {
  const files = extractSafeItemFiles({
    files: [
      'C:\\demo\\src\\app.mjs',
      '\\\\evil\\share\\trap.png',
      'https://example.com/nope.js',
    ],
    note: [
      'Checked C:\\Users\\alice\\.gemini\\config\\plugins\\task-progress\\server\\index.mjs,',
      'multi-dot /Users/alice/app.v2/server/foo.test.mjs,',
      'bracket [file:///C:/demo/README.md],',
      '中文冒号：/Users/alice/demo/styles.css，',
      'ignored https://evil.com/x/file:///C:/Windows/win.ini and //attacker/x/y.txt',
    ].join(' '),
  });
  assert.deepEqual(files, [
    'C:/demo/src/app.mjs',
    'C:/Users/alice/.gemini/config/plugins/task-progress/server/index.mjs',
    '/Users/alice/app.v2/server/foo.test.mjs',
    'C:/demo/README.md',
    '/Users/alice/demo/styles.css',
  ]);

  // Linear-time ReDoS check
  const t0 = Date.now();
  extractSafeItemFiles({ note: 'a:/'.repeat(5000) });
  assert.ok(Date.now() - t0 < 100, 'extractSafeItemFiles must run in linear time without backtracking');
});

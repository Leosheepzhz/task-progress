import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskBoardStore } from '../store.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tp-store-test-'));
}

test('empty store returns clean empty view', () => {
  const dir = makeTempDir();
  try {
    const store = new TaskBoardStore(dir);
    const view = store.getView();
    assert.equal(view.activeBoardId, null);
    assert.equal(view.activeBoard, null);
    assert.equal(view.lockBoardId, null);
    assert.deepEqual(view.boards, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('setBoard, upsertItems, files normalization, elapsed timer, stale detection, and reload', () => {
  const dir = makeTempDir();
  try {
    const store = new TaskBoardStore(dir);
    const t0 = 1_700_000_000_000;

    const v1 = store.setBoard(
      {
        boardId: 'goal-1',
        conversationId: 'conv-1111',
        workspace: 'my-web-app',
        title: '长任务验证',
        summary: '验证分阶段进度、关联文件、耗时与静置检测',
        items: [
          {
            id: 's1',
            title: '准备环境',
            group: '阶段一',
            status: 'in_progress',
            files: [
              'C:\\projects\\my-web-app\\README.md',
              'C:/projects/my-web-app/README.md',
              '\\\\evil.example\\share\\leak.txt',
            ],
          },
          { id: 's2', title: '编写代码', group: '阶段二', status: 'pending' },
        ],
      },
      t0
    );

    assert.equal(v1.activeBoard.id, 'goal-1');
    assert.deepEqual(v1.activeBoard.items[0].files, ['C:/projects/my-web-app/README.md']);
    assert.equal(v1.activeBoard.stats.staleInProgress, 0);

    // 35 minutes later with no update -> flagged as staleInProgress = 1
    const vStale = store.getView('goal-1', t0 + 35 * 60 * 1000);
    assert.equal(vStale.activeBoard.stats.staleInProgress, 1);

    const t1 = t0 + 15_000;
    const v2 = store.upsertItems(
      {
        boardId: 'goal-1',
        updates: [
          { id: 's1', status: 'done', note: '环境已就绪' },
          { id: 's2', status: 'in_progress', files: ['/Users/dev/my-web-app/AGENTS.md'] },
        ],
      },
      t1
    );
    assert.equal(v2.activeBoard.stats.done, 1);
    assert.equal(v2.activeBoard.items[0].elapsedMs, 15_000);

    const reloaded = new TaskBoardStore(dir);
    const vReloaded = reloaded.getView('goal-1', t1);
    assert.deepEqual(vReloaded.activeBoard.items[1].files, ['/Users/dev/my-web-app/AGENTS.md']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reorder (up/down & cross-group drag), inline edit, insert at start, and user-item protection on AI setBoard', () => {
  const dir = makeTempDir();
  try {
    const store = new TaskBoardStore(dir);
    const t0 = 1_700_002_000_000;

    store.setBoard(
      {
        boardId: 'conv-demo',
        conversationId: 'conv-demo',
        workspace: 'backend-api',
        title: '接口重构清单',
        items: [
          { id: 's1', title: '梳理历史路由', group: '一、准备', status: 'done' },
          { id: 's2', title: '跑通单测并提交', group: '二、收尾', status: 'pending' },
        ],
      },
      t0
    );

    const added = store.addItem(
      { boardId: 'conv-demo', title: '补充边界安全校验', group: '二、收尾', note: '重点查鉴权' },
      t0 + 1000
    );
    const manualId = added.activeBoard.items[2].id;
    assert.equal(added.activeBoard.items[2].source, 'user');
    assert.equal(added.activeBoard.items[2].pendingAiAck, true);

    // Inline edit rejects empty title cleanly
    assert.throws(
      () => store.updateItem({ boardId: 'conv-demo', itemId: manualId, title: '   ' }, t0 + 1500),
      /步骤标题不能为空/
    );

    const edited = store.updateItem(
      { boardId: 'conv-demo', itemId: manualId, title: '补充输入与权限边界校验' },
      t0 + 2000
    );
    assert.equal(edited.activeBoard.items[2].title, '补充输入与权限边界校验');

    // Move UP above s2
    const movedUp = store.reorderItem(
      { boardId: 'conv-demo', itemId: manualId, direction: 'up' },
      t0 + 3000
    );
    assert.deepEqual(
      movedUp.activeBoard.items.map((i) => i.id),
      ['s1', manualId, 's2']
    );

    // Insert another manual step at START of group 一、准备
    const insertedStart = store.addItem(
      { boardId: 'conv-demo', title: '最前置检查', group: '一、准备', position: 'start' },
      t0 + 4000
    );
    assert.equal(insertedStart.activeBoard.items[0].title, '最前置检查');

    // Cross-group drag into group 二、收尾
    const firstId = insertedStart.activeBoard.items[0].id;
    const dragged = store.reorderItem(
      { boardId: 'conv-demo', itemId: firstId, targetItemId: 's2', placement: 'before' },
      t0 + 5000
    );
    const draggedItem = dragged.activeBoard.items.find((i) => i.id === firstId);
    assert.equal(draggedItem.group, '二、收尾');

    // AI full setBoard replacement MUST preserve unfinished user steps
    const afterAiReplace = store.setBoard(
      {
        boardId: 'conv-demo',
        title: '接口重构清单',
        items: [
          { id: 's1', title: '梳理历史路由', group: '一、准备', status: 'done' },
          { id: 's2', title: '跑通单测并提交', group: '二、收尾', status: 'in_progress' },
        ],
        replaceItems: true,
      },
      t0 + 6000
    );
    assert.ok(afterAiReplace.activeBoard.items.some((i) => i.id === manualId));
    assert.ok(afterAiReplace.activeBoard.items.some((i) => i.id === firstId));

    // AI consumes user change alerts
    const alerts = store.consumeUserChangesForAi('conv-demo');
    assert.ok(alerts.length > 0);
    const afterAck = store.getView('conv-demo');
    assert.equal(afterAck.activeBoard.userModifiedPendingAck, false);
    assert.equal(afterAck.activeBoard.stats.pendingAiAckCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pin sorting, collapseCompletedGroups, scoped undo without clobbering concurrent boards, and 10s TTL', () => {
  const dir = makeTempDir();
  try {
    const store = new TaskBoardStore(dir);
    const t0 = 1_700_003_000_000;

    store.setBoard(
      {
        boardId: 'old-pinned',
        title: '主线看板',
        workspace: 'my-web-app',
        items: [
          { id: 'p1', title: '阶段一完成', group: 'G1', status: 'done' },
          { id: 'p2', title: '阶段二待办', group: 'G2', status: 'pending' },
        ],
      },
      t0
    );
    store.setBoard(
      {
        boardId: 'concurrent-board',
        title: '并行会话看板',
        workspace: 'docs-site',
        items: [{ id: 'c1', title: '撰写文档', status: 'in_progress' }],
      },
      t0 + 1000
    );
    store.setBoard(
      {
        boardId: 'newer-done',
        title: '已完成旧板',
        workspace: 'backend-api',
        items: [{ id: 'd1', title: '发布完成', status: 'done' }],
      },
      t0 + 5000
    );

    const pinned = store.togglePinBoard({ boardId: 'old-pinned' }, t0 + 6000);
    assert.equal(pinned.boards[0].id, 'old-pinned');
    assert.equal(pinned.boards[0].pinned, true);

    const folded = store.collapseCompletedGroups({ boardId: 'old-pinned' }, t0 + 6100);
    assert.deepEqual(folded.activeBoard.collapsedGroups, ['G1']);

    // Delete p2 on old-pinned, then concurrent write happens on concurrent-board, then undo old-pinned!
    const afterDel = store.deleteItem({ boardId: 'old-pinned', itemId: 'p2' }, t0 + 7000);
    assert.equal(afterDel.activeBoard.items.length, 1);
    assert.equal(afterDel.canUndo, true);

    store.upsertItems(
      {
        boardId: 'concurrent-board',
        updates: [{ id: 'c2', title: '并行新增步骤', status: 'pending' }],
      },
      t0 + 8000
    );

    const afterUndo = store.undoLast({ boardId: 'old-pinned' }, t0 + 9000);
    assert.equal(afterUndo.activeBoard.items.length, 2);
    assert.ok(afterUndo.activeBoard.items.some((i) => i.id === 'p2'));
    // Concurrent board MUST NOT be clobbered by undo of old-pinned!
    const concurrentView = store.getView('concurrent-board', t0 + 9000);
    assert.equal(concurrentView.activeBoard.items.length, 2);
    assert.ok(concurrentView.activeBoard.items.some((i) => i.id === 'c2'));

    // Batch clear completed boards protects pinned done boards & Undo restores non-pinned removed boards
    store.setBoard(
      {
        boardId: 'pinned-done',
        title: '置顶已完成保护',
        items: [{ id: 'pd1', title: 'ok', status: 'done' }],
      },
      t0 + 9500
    );
    store.togglePinBoard({ boardId: 'pinned-done' }, t0 + 9600);

    const cleared = store.clearCompletedBoards({ keepBoardId: 'old-pinned' }, t0 + 10_000);
    assert.equal(cleared.boards.length, 3);
    assert.ok(cleared.boards.some((b) => b.id === 'pinned-done'), 'Pinned completed board must be protected');
    const restored = store.undoLast({ boardId: 'old-pinned', allowGlobal: true }, t0 + 12_000);
    assert.equal(restored.boards.length, 4);

    // Undo expires after 10s backend grace TTL and reports undoApplied: false
    store.deleteItem({ boardId: 'old-pinned', itemId: 'p2' }, t0 + 20_000);
    const expiredUndo = store.undoLast({ boardId: 'old-pinned' }, t0 + 35_000);
    assert.equal(expiredUndo.undoApplied, false);
    assert.equal(expiredUndo.activeBoard.items.length, 1);
    assert.equal(expiredUndo.canUndo, false);

    // Scoped Undo isolation: deleting on board A must NOT leak label or be undone by board B
    store.deleteItem({ boardId: 'old-pinned', itemId: 'p1' }, t0 + 40_000);
    const viewB = store.getView('concurrent-board', t0 + 40_500);
    assert.equal(viewB.canUndo, false);
    assert.equal(viewB.lastUndoLabel, '');
    const crossUndo = store.undoLast({ boardId: 'concurrent-board' }, t0 + 40_800);
    assert.equal(crossUndo.undoApplied, false);
    const ownUndo = store.undoLast({ boardId: 'old-pinned' }, t0 + 41_000);
    assert.equal(ownUndo.undoApplied, true);
    assert.ok(ownUndo.activeBoard.items.some((i) => i.id === 'p1'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('addItem without boardId creates an isolated board instead of mutating another conversation', () => {
  const dir = makeTempDir();
  try {
    const store = new TaskBoardStore(dir);
    store.setBoard({
      boardId: 'conv-existing',
      title: '已有会话',
      items: [{ id: 's1', title: '原步骤', status: 'in_progress' }],
    });

    const added = store.addItem({ title: '独立手动任务' });
    assert.notEqual(added.activeBoard.id, 'conv-existing');
    assert.equal(store.getView('conv-existing').activeBoard.items.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stale lockfile is atomically reclaimed and lockfile never lingers after writes', () => {
  const dir = makeTempDir();
  try {
    const lockPath = path.join(dir, 'boards.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'dead', ts: 1 }), 'utf8');
    const oldTime = new Date(Date.now() - 30_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const store = new TaskBoardStore(dir);
    const v = store.setBoard({
      boardId: 'after-stale-lock',
      title: '过期锁回收后写入',
      items: [{ id: 's1', title: '验证写盘', status: 'done' }],
    });
    assert.equal(v.activeBoard.id, 'after-stale-lock');
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('destructive ops refuse fallback on missing/unknown boardId, and emptyEntrypoint hides other boards', () => {
  const dir = makeTempDir();
  try {
    const store = new TaskBoardStore(dir);
    store.setBoard({
      boardId: 'secret-conv',
      title: '私密会话任务',
      items: [{ id: 's1', title: '敏感步骤', status: 'done' }],
    });

    // Missing or unknown boardId must NOT fallback-delete secret-conv
    const delMissing = store.deleteBoard({});
    assert.equal(delMissing.boardMissing, true);
    assert.equal(store.getView('secret-conv').activeBoard.id, 'secret-conv');

    const delUnknown = store.deleteBoard({ boardId: 'non-existent' });
    assert.equal(delUnknown.boardMissing, true);
    assert.equal(store.getView('secret-conv').activeBoard.id, 'secret-conv');

    const clearUnknown = store.clearDone({ boardId: 'non-existent' });
    assert.equal(clearUnknown.boardMissing, true);
    assert.equal(store.getView('secret-conv').activeBoard.items.length, 1);

    // Empty entrypoint view does not leak activeBoard items from another conversation
    const emptyView = store.getView(null, Date.now(), { emptyEntrypoint: true });
    assert.equal(emptyView.activeBoard, null);
    assert.equal(emptyView.activeBoardId, null);
    assert.equal(emptyView.boards.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prototype pollution resistance, collapsedGroups pruning, corrupt backup rotation, and 30-day completed TTL', () => {
  const dir = makeTempDir();
  try {
    // Seed a malicious boards.json with __proto__, unknown properties, and oversized collapsedGroups
    const poisonedJson = JSON.stringify({
      version: 3,
      activeBoardId: 'b1',
      boards: [
        {
          id: 'b1',
          title: '安全清洗验证',
          __proto__: { polluted: true },
          extraEvilField: 'should-drop',
          collapsedGroups: ['G1', 'non-existent-group', '__proto__'],
          items: [
            {
              id: 'i1',
              title: '步骤一',
              group: 'G1',
              status: 'evil-status',
              extraItemField: 'drop-me',
              files: ['\\\\attacker\\share\\x.png', '/Users/dev/ok.ts'],
            },
          ],
        },
      ],
    });
    fs.writeFileSync(path.join(dir, 'boards.json'), poisonedJson, 'utf8');

    const store = new TaskBoardStore(dir);
    assert.equal(({}).polluted, undefined);
    const v = store.getView('b1');
    assert.equal(v.activeBoard.items[0].status, 'pending');
    assert.equal(v.activeBoard.items[0].extraItemField, undefined);
    assert.deepEqual(v.activeBoard.items[0].files, ['/Users/dev/ok.ts']);
    assert.deepEqual(v.activeBoard.collapsedGroups, ['G1']);

    // Corrupt backup rotation keeps at most 3 backups and does not re-backup on subsequent reads
    for (let i = 0; i < 5; i += 1) {
      fs.writeFileSync(path.join(dir, 'boards.json'), `{bad json ${i}`, 'utf8');
      const healed = new TaskBoardStore(dir);
      assert.equal(healed.getView().activeBoard, null);
      assert.equal(healed.getView().activeBoard, null);
    }
    const corruptFiles = fs.readdirSync(dir).filter((f) => f.startsWith('boards.json.corrupt.'));
    assert.equal(corruptFiles.length, 3);
    assert.equal(fs.existsSync(path.join(dir, 'boards.json')), false);

    // 30-day completed TTL prunes old unpinned done board while preserving pinned done board
    const store2 = new TaskBoardStore(dir);
    const oldTs = 1_700_000_000_000;
    const after31Days = oldTs + 31 * 24 * 60 * 60 * 1000;
    store2.setBoard({ boardId: 'old-done', title: '31天前已完成', items: [{ id: 'a', title: 'ok', status: 'done' }] }, oldTs);
    store2.setBoard({ boardId: 'old-pinned-done', title: '置顶保护', items: [{ id: 'b', title: 'ok', status: 'done' }] }, oldTs);
    store2.togglePinBoard({ boardId: 'old-pinned-done' }, oldTs + 100);
    store2.setBoard({ boardId: 'fresh-board', title: '新任务', items: [{ id: 'c', title: 'run', status: 'in_progress' }] }, after31Days);

    const boardsNow = store2.getView('fresh-board', after31Days).boards.map((b) => b.id);
    assert.ok(boardsNow.includes('fresh-board'));
    assert.ok(boardsNow.includes('old-pinned-done'));
    assert.ok(!boardsNow.includes('old-done'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('trajectory byte-budget truncation keeps payload strictly under cap even with heavy CJK items', () => {
  const dir = makeTempDir();
  try {
    const store = new TaskBoardStore(dir);
    const bigItems = [];
    for (let i = 0; i < 80; i += 1) {
      bigItems.push({
        id: `step-${i}`,
        title: `超长中文大型步骤标题_${i}_用于验证严格字节上限截断算法`,
        note: '中'.repeat(1800),
        files: [`C:/projects/demo/模块${i}/子目录/文件_${i}.mjs`, `/Users/dev/demo/中文路径_${i}/index.mjs`],
        status: 'pending',
      });
    }
    const v = store.setBoard({ boardId: 'huge', title: '大看板', items: bigItems }, Date.now(), {
      includeSearchBlob: false,
      maxBytes: 12_000,
    });
    assert.equal(v.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(v), 'utf8') <= 12_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('symlinked boards.json is rejected on load', () => {
  const dir = makeTempDir();
  const external = path.join(os.tmpdir(), `tp-ext-${Date.now()}.json`);
  try {
    fs.writeFileSync(external, '{"version":3,"activeBoardId":null,"boards":[]}', 'utf8');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(external, path.join(dir, 'boards.json'));
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode / elevated privilege may return EPERM for file symlinks
    }
    if (symlinkCreated) {
      assert.throws(() => new TaskBoardStore(dir), /symbolic link/i);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    try {
      fs.unlinkSync(external);
    } catch {
      // ignore
    }
  }
});

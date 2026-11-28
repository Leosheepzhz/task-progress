import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_INDEX = path.resolve(__dirname, '..', 'index.mjs');
const SERVER_BUNDLE = path.resolve(__dirname, '..', 'dist', 'server.mjs');
const PKG_VERSION = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')
).version;

async function connectClient(entryPath, dataDir, extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPath, `--data-dir=${dataDir}`],
    env: { ...process.env, ...extraEnv },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-client', version: PKG_VERSION }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

test('v1.4.0 MCP JSON-RPC stdio full e2e: security, CSP, error contracts, AI alert closure, and cold restart', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-mcp-e2e-'));
  let conn1;
  let conn2;
  try {
    conn1 = await connectClient(SERVER_INDEX, dataDir);
    const { client } = conn1;

    // 1. Capabilities & tools
    assert.ok(client.getServerCapabilities()?.resources);
    assert.ok(client.getServerCapabilities()?.tools);

    const toolsRes = await client.listTools();
    const mainTool = toolsRes.tools.find((t) => t.name === 'task_progress');
    const appTool = toolsRes.tools.find((t) => t.name === 'app_task_progress_action');
    assert.ok(mainTool && appTool);
    assert.equal(mainTool._meta?.ui?.resourceUri, 'ui://task-progress/app.html');
    assert.deepEqual(mainTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: '任务进度' },
      { type: 'global', title: '任务进度' },
    ]);
    assert.ok(!mainTool.inputSchema?.required || mainTool.inputSchema.required.length === 0);
    assert.deepEqual(appTool._meta?.ui?.visibility, ['app']);

    // 2. Resource HTML + explicit CSP & permissions compliance
    const resRead = await client.readResource({ uri: 'ui://task-progress/app.html' });
    const contentItem = resRead.contents[0];
    assert.equal(contentItem.mimeType, 'text/html;profile=mcp-app');
    assert.equal(contentItem._meta?.ui?.prefersBorder, false);
    assert.deepEqual(contentItem._meta?.ui?.csp, {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    });
    assert.deepEqual(contentItem._meta?.ui?.permissions, {});

    const html = contentItem.text;
    assert.ok(html.length > 5000 && Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);
    assert.ok(!/<script[^>]+src=/i.test(html));
    assert.ok(!/<link[^>]+rel=["']stylesheet["']/i.test(html));
    assert.ok(!/<html[^>]*data-theme=["']dark["']/i.test(html), 'Must not hardcode dark theme on <html>');
    assert.ok(html.includes('\\\\u003c'), 'UI bundle must Unicode-escape < inside <task_data> JSON');
    assert.ok(!html.includes('addEventListener("blur"'), 'UI bundle must not freeze animations on iframe blur');

    // 3. AI creates board (sanitizing unsafe UNC files)
    const created = await client.callTool({
      name: 'task_progress',
      arguments: {
        action: 'set_board',
        boardId: 'conv-e2e',
        conversationId: 'conv-e2e',
        workspace: 'my-web-app',
        title: '前后端联调闭环',
        items: [
          {
            id: 's1',
            title: '实现认证中间件',
            group: '开发',
            status: 'in_progress',
            files: ['C:\\projects\\my-web-app\\auth.mjs', '\\\\evil.example\\share\\leak.png'],
          },
          { id: 's2', title: '跑通端到端测试', group: '收尾', status: 'pending' },
        ],
      },
    });
    assert.deepEqual(created.structuredContent.activeBoard.items[0].files, ['C:/projects/my-web-app/auth.mjs']);

    // 4. Empty & unbound calls must NOT leak activeBoard or consume another board's pending user changes
    const emptyCall = await client.callTool({ name: 'task_progress', arguments: {} });
    assert.equal(emptyCall.structuredContent.activeBoard, null);
    assert.equal(emptyCall.structuredContent.boards.length, 1);

    const viewNoId = await client.callTool({ name: 'task_progress', arguments: { action: 'view' } });
    assert.equal(viewNoId.structuredContent.activeBoard, null);

    const invalidBoardId = await client.callTool({
      name: 'task_progress',
      arguments: { action: 'view', boardId: 'bad id with space' },
    });
    assert.equal(invalidBoardId.isError, true);

    const protoBoardId = await client.callTool({
      name: 'task_progress',
      arguments: { action: 'view', boardId: '__proto__' },
    });
    assert.equal(protoBoardId.isError, true);

    const upsertNoId = await client.callTool({
      name: 'task_progress',
      arguments: { action: 'upsert_items', updates: [{ id: 's1', status: 'done' }] },
    });
    assert.equal(upsertNoId.isError, true);

    const refreshUnbound = await client.callTool({
      name: 'app_task_progress_action',
      arguments: { action: 'refresh' },
    });
    assert.equal(refreshUnbound.structuredContent.activeBoard, null);

    // 5. Destructive actions without boardId or on missing board return isError: true
    const badDel = await client.callTool({
      name: 'task_progress',
      arguments: { action: 'delete_board' },
    });
    assert.equal(badDel.isError, true);

    const missingSelect = await client.callTool({
      name: 'app_task_progress_action',
      arguments: { action: 'select_board', boardId: 'does-not-exist' },
    });
    assert.equal(missingSelect.isError, true);

    const emptyAdd = await client.callTool({
      name: 'app_task_progress_action',
      arguments: { action: 'add_item', boardId: 'conv-e2e', title: '   ' },
    });
    assert.equal(emptyAdd.isError, true);

    const emptyUndo = await client.callTool({
      name: 'app_task_progress_action',
      arguments: { action: 'undo_last', boardId: 'conv-e2e' },
    });
    assert.equal(emptyUndo.isError, true);

    // 6. User manually adds step, edits it, deletes & undoes, pins board
    const added = await client.callTool({
      name: 'app_task_progress_action',
      arguments: {
        action: 'add_item',
        boardId: 'conv-e2e',
        title: '检查错误日志输出',
        group: '收尾',
        position: 'start',
      },
    });
    const manualId = added.structuredContent.activeBoard.items[1].id;
    assert.equal(added.structuredContent.activeBoard.items[1].title, '检查错误日志输出');
    assert.equal(added.structuredContent.activeBoard.userModifiedPendingAck, true);

    await client.callTool({
      name: 'app_task_progress_action',
      arguments: {
        action: 'update_item',
        boardId: 'conv-e2e',
        itemId: manualId,
        title: '核对鉴权与日志脱敏',
        note: '确保无明文凭据',
      },
    });

    const afterDel = await client.callTool({
      name: 'app_task_progress_action',
      arguments: { action: 'delete_item', boardId: 'conv-e2e', itemId: manualId },
    });
    assert.equal(afterDel.structuredContent.activeBoard.items.length, 2);
    assert.equal(afterDel.structuredContent.canUndo, true);

    const afterUndo = await client.callTool({
      name: 'app_task_progress_action',
      arguments: { action: 'undo_last', boardId: 'conv-e2e' },
    });
    assert.equal(afterUndo.structuredContent.activeBoard.items.length, 3);

    const pinned = await client.callTool({
      name: 'app_task_progress_action',
      arguments: { action: 'toggle_pin_board', boardId: 'conv-e2e' },
    });
    assert.equal(pinned.structuredContent.activeBoard.pinned, true);

    // 7. AI updates s1 -> receives user change alert & clears pendingAiAck
    const aiUpdate = await client.callTool({
      name: 'task_progress',
      arguments: {
        action: 'upsert_items',
        boardId: 'conv-e2e',
        conversationId: 'conv-e2e',
        updates: [{ id: 's1', status: 'done', note: '中间件已通过单测' }],
      },
    });
    assert.ok(aiUpdate.content[0].text.includes('用户手动调整提醒'));
    assert.equal(aiUpdate.structuredContent.activeBoard.userModifiedPendingAck, false);

    // 8. Cold restart via zero-dependency bundled server/dist/server.mjs!
    await conn1.client.close();
    conn1 = null;

    assert.ok(fs.existsSync(SERVER_BUNDLE), 'server/dist/server.mjs must exist (run npm run build first)');
    conn2 = await connectClient(SERVER_BUNDLE, dataDir);
    const reloaded = await conn2.client.callTool({
      name: 'app_task_progress_action',
      arguments: { action: 'refresh_all', boardId: 'conv-e2e' },
    });
    assert.equal(reloaded.structuredContent.activeBoard.pinned, true);
    assert.equal(reloaded.structuredContent.activeBoard.items.length, 3);
    assert.equal(reloaded.structuredContent.activeBoard.items[1].title, '核对鉴权与日志脱敏');
    assert.ok(reloaded.structuredContent.boards[0].searchBlob.includes('前后端联调闭环'));
  } finally {
    if (conn1) await conn1.client.close().catch(() => {});
    if (conn2) await conn2.client.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('TASK_PROGRESS_APP_HTML arbitrary file read is blocked unless TASK_PROGRESS_DEV_HTML=1 and inside server root', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-mcp-sec-'));
  const secretFile = path.join(dataDir, 'secret.html');
  fs.writeFileSync(secretFile, '<html>TOP_SECRET_MARKER_DO_NOT_LEAK</html>', 'utf8');
  let conn;
  try {
    conn = await connectClient(SERVER_BUNDLE, dataDir, {
      TASK_PROGRESS_APP_HTML: secretFile,
      TASK_PROGRESS_DEV_HTML: '1',
    });
    const resRead = await conn.client.readResource({ uri: 'ui://task-progress/app.html' });
    const html = resRead.contents[0].text;
    assert.ok(!html.includes('TOP_SECRET_MARKER_DO_NOT_LEAK'), 'Must refuse reading arbitrary external files');
    assert.ok(html.includes('<!DOCTYPE html>'));
  } finally {
    if (conn) await conn.client.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('task_progress delete_board never leaks another conversation board or lockBoardId', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-mcp-del-iso-'));
  let conn;
  try {
    conn = await connectClient(SERVER_BUNDLE, dataDir);
    await conn.client.callTool({
      name: 'task_progress',
      arguments: {
        action: 'set_board',
        boardId: 'conv-secret-b',
        conversationId: 'conv-secret-b',
        workspace: 'private-ws',
        title: '机密项目B看板',
        items: [{ id: 'b1', title: '敏感步骤B', status: 'in_progress' }],
      },
    });
    await conn.client.callTool({
      name: 'task_progress',
      arguments: {
        action: 'set_board',
        boardId: 'conv-a',
        conversationId: 'conv-a',
        workspace: 'public-ws',
        title: '会话A看板',
        items: [{ id: 'a1', title: '步骤A', status: 'done' }],
      },
    });

    const delRes = await conn.client.callTool({
      name: 'task_progress',
      arguments: { action: 'delete_board', boardId: 'conv-a' },
    });
    assert.ok(!delRes.isError);
    assert.equal(delRes.structuredContent.activeBoard, null);
    assert.equal(delRes.structuredContent.lockBoardId, null);
    assert.equal(delRes.structuredContent.deletedBoardId, 'conv-a');
    const summaryText = delRes.content[0].text;
    assert.ok(!summaryText.includes('机密项目B看板'), 'Text response must not leak another conversation title');
    assert.ok(!summaryText.includes('敏感步骤B'), 'Text response must not leak another conversation step');
    assert.ok(!summaryText.includes('conv-secret-b'), 'Text response must not leak another conversation id');
  } finally {
    if (conn) await conn.client.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('symlinked server entrypoint still boots cleanly and completes MCP handshake', async () => {
  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-mcp-link-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-mcp-link-data-'));
  const linkEntry = path.join(linkDir, 'server-link.mjs');
  let conn;
  try {
    let created = false;
    try {
      fs.symlinkSync(SERVER_BUNDLE, linkEntry);
      created = true;
    } catch {
      // Skip symlink creation on unprivileged Windows environments without Developer Mode
    }
    if (created) {
      conn = await connectClient(linkEntry, dataDir);
      const tools = await conn.client.listTools();
      assert.ok(tools.tools.some((t) => t.name === 'task_progress'));
    }
  } finally {
    if (conn) await conn.client.close().catch(() => {});
    fs.rmSync(linkDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

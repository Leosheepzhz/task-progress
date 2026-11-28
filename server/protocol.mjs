import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { TRAJECTORY_MAX_BYTES } from './store.mjs';
import { sanitizeIdentifier } from './path-safety.mjs';

export const APP_RESOURCE_URI = 'ui://task-progress/app.html';
const MAX_APP_HTML_BYTES = 10 * 1024 * 1024;
const MAX_DEV_HTML_BYTES = 5 * 1024 * 1024;

const STRICT_RESOURCE_UI_META = {
  prefersBorder: false,
  csp: {
    connectDomains: [],
    resourceDomains: [],
    frameDomains: [],
    baseUriDomains: [],
  },
  permissions: {},
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveServerVersion() {
  if (typeof __APP_VERSION__ === 'string' && __APP_VERSION__) {
    return __APP_VERSION__;
  }
  try {
    const pkgPath =
      path.basename(__dirname) === 'dist'
        ? path.join(path.dirname(__dirname), 'package.json')
        : path.join(__dirname, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return String(pkg.version || '1.4.0');
  } catch {
    return '1.4.0';
  }
}

const StatusEnum = z.enum(['pending', 'in_progress', 'done', 'blocked']);
const FilesSchema = z
  .array(z.string().min(1).max(260))
  .max(12)
  .optional()
  .describe('与该步骤关联的本地文件绝对路径列表（面板中点击可直接在辅助栏打开，仅支持本地绝对路径）');

const TaskItemInputSchema = z.object({
  id: z.string().min(1).max(96).optional().describe('步骤唯一标识，如 step-1；不传自动生成'),
  title: z.string().min(1).max(160).describe('步骤标题，简洁明确'),
  group: z.string().max(80).optional().describe('所属阶段或分组名称'),
  status: StatusEnum.optional().describe('状态：pending / in_progress / done / blocked'),
  note: z.string().max(2000).optional().describe('备注说明、产出摘要或阻塞原因'),
  files: FilesSchema,
});

const TaskItemUpdateSchema = z.object({
  id: z.string().min(1).max(96).describe('要更新或新增的步骤 ID'),
  title: z.string().min(1).max(160).optional().describe('可选，修改标题或新增步骤时必填'),
  group: z.string().max(80).optional().describe('可选，所属阶段或分组名称'),
  status: StatusEnum.optional().describe('目标状态：pending / in_progress / done / blocked'),
  note: z.string().max(2000).optional().describe('可选，更新备注说明或验证结果'),
  files: FilesSchema,
});

function formatDurationShort(ms) {
  const sec = Math.max(0, Math.floor((ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}m${s > 0 ? ` ${s}s` : ''}`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}h ${rm}m`;
}

function buildTextSummary(view, userAlerts = []) {
  const board = view.activeBoard;
  if (!board) {
    return '当前还没有绑定任务板。可调用 task_progress（action: "set_board"，传入当前 Conversation ID 作为 boardId）创建实时进度清单。';
  }
  const st = board.stats;
  const activeItems = board.items.filter((i) => i.status === 'in_progress').map((i) => i.title);
  const blockedItems = board.items.filter((i) => i.status === 'blocked').map((i) => i.title);
  const wsTag = board.workspace ? `[${board.workspace}] ` : '';
  const parts = [
    `${wsTag}任务板「${board.title}」(boardId=${board.id})：${st.done}/${st.total} 已完成 (${st.percent}%)`,
    `进行中 ${st.inProgress}，待处理 ${st.pending}${st.blocked > 0 ? `，阻塞 ${st.blocked}` : ''}`,
    `累计耗时 ${formatDurationShort(st.totalElapsedMs)}`,
  ];
  if (activeItems.length > 0) {
    parts.push(`当前步骤：${activeItems.slice(0, 2).join('；')}`);
  }
  if (blockedItems.length > 0) {
    parts.push(`阻塞项：${blockedItems.slice(0, 2).join('；')}`);
  }
  let text = parts.join(' | ');
  if (Array.isArray(userAlerts) && userAlerts.length > 0) {
    const orderedPreview = board.items
      .filter((i) => i.status !== 'done')
      .slice(0, 6)
      .map((i, idx) => `${idx + 1}.[${i.status}] ${i.title}(id=${i.id})`)
      .join(' ; ');
    text += `\n⚠️ [用户手动调整提醒] 用户在面板改动了本任务板：${userAlerts.join('；')}。当前未完成顺序：${orderedPreview || '无'}。请按用户最新调整推进！`;
  }
  return text;
}

function makeToolResult(view, prefix = '', userAlerts = []) {
  const summary = buildTextSummary(view, userAlerts);
  const text = prefix ? `${prefix} — ${summary}` : summary;
  return {
    content: [{ type: 'text', text }],
    structuredContent: view,
  };
}

function makeErrorResult(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: String(message || '操作失败') }],
  };
}

function extractMetaConversationId(extra) {
  const meta = extra?._meta;
  if (!meta || typeof meta !== 'object') return undefined;
  const candidate =
    meta.conversationId ||
    meta.conversation_id ||
    meta['com.google.antigravity/conversationId'];
  return sanitizeIdentifier(candidate, 96) || undefined;
}

function buildFallbackDiagnosticHtml(reason) {
  const safeReason = String(reason || 'UI bundle unavailable')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <title>实时任务进度 — 诊断</title>
  <style>
    body { margin: 0; padding: 20px; font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; }
    .box { max-width: 440px; margin: 24px auto; padding: 16px 18px; border-radius: 12px; border: 1px solid #334155; background: #1e293b; }
    h3 { margin: 0 0 8px; font-size: 14px; }
    p { margin: 6px 0; font-size: 12px; line-height: 1.6; color: #cbd5e1; }
    code { padding: 2px 6px; border-radius: 4px; background: #0f172a; color: #38bdf8; }
  </style>
</head>
<body>
  <div class="box">
    <h3>实时任务进度面板资源不可用</h3>
    <p>原因：${safeReason}</p>
    <p>请在插件 <code>server/</code> 目录执行 <code>npm run build</code> 重新生成前端产物，然后在 MCP Servers 设置中重启本服务。</p>
  </div>
</body>
</html>`;
}

function realPathNative(p) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function readRegularHtmlUnderCap(filePath, maxBytes, label) {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file`);
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size === 0 || fst.size >= maxBytes) {
      throw new Error(`${label} size out of bounds`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readSafeAppHtml({ htmlPath, allowedHtmlRoot }) {
  const envHtml = process.env.TASK_PROGRESS_APP_HTML;
  const devOverrideEnabled = process.env.TASK_PROGRESS_DEV_HTML === '1';

  if (envHtml && devOverrideEnabled) {
    try {
      const candidate = path.resolve(envHtml);
      if (path.extname(candidate).toLowerCase() !== '.html') {
        throw new Error('dev HTML override must have .html extension');
      }
      const st = fs.lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('dev HTML override must be a regular non-symlink file');
      }
      const realRoot = realPathNative(allowedHtmlRoot);
      const realTarget = realPathNative(candidate);
      const rel = path.relative(realRoot, realTarget);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error('dev HTML override escapes allowed server directory');
      }
      return readRegularHtmlUnderCap(realTarget, MAX_DEV_HTML_BYTES, 'dev HTML override');
    } catch (err) {
      console.error('[task-progress] Rejected TASK_PROGRESS_APP_HTML override, falling back to default:', err?.message || err);
    }
  } else if (envHtml && !devOverrideEnabled) {
    console.error('[task-progress] Ignoring TASK_PROGRESS_APP_HTML without TASK_PROGRESS_DEV_HTML=1');
  }

  try {
    const resolved = path.resolve(htmlPath);
    return readRegularHtmlUnderCap(resolved, MAX_APP_HTML_BYTES, 'dist/app.html');
  } catch (err) {
    console.error('[task-progress] Failed to read app.html:', err?.message || err);
    return buildFallbackDiagnosticHtml('未找到有效的 server/dist/app.html 构建产物');
  }
}

export function createTaskProgressServer({ store, htmlPath, allowedHtmlRoot = null }) {
  const serverVersion = resolveServerVersion();
  const safeRoot =
    allowedHtmlRoot ||
    (path.basename(path.dirname(path.resolve(htmlPath))) === 'dist'
      ? path.dirname(path.dirname(path.resolve(htmlPath)))
      : path.dirname(path.resolve(htmlPath)));

  const server = new McpServer(
    {
      name: 'task-progress',
      version: serverVersion,
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    }
  );

  // 1. Single-file self-contained MCP App UI resource with explicit minimal CSP & permissions
  registerAppResource(
    server,
    '实时任务进度面板',
    APP_RESOURCE_URI,
    {
      description: 'Antigravity 实时任务清单与进度可视化面板（按会话严格隔离 + 拖拽编辑防冲掉 + 自动同步总控台）',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: STRICT_RESOURCE_UI_META,
      },
    },
    async () => {
      const html = readSafeAppHtml({ htmlPath, allowedHtmlRoot: safeRoot });
      return {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: STRICT_RESOURCE_UI_META,
            },
          },
        ],
      };
    }
  );

  // 2. Primary tool exposed to model + aux_pane + global entrypoints
  registerAppTool(
    server,
    'task_progress',
    {
      title: '任务进度',
      description:
        '创建、查看或实时更新当前会话的任务进度面板。务必传入当前会话的 Conversation ID 作为 boardId（及 conversationId）并填入 workspace；涉及重要源码/报告可附本地绝对路径 files。若用户在面板手动追加或调整了步骤，本工具回执会主动提醒，请按最新顺序推进。空参调用返回默认视图。',
      inputSchema: {
        action: z
          .enum(['view', 'set_board', 'upsert_items', 'clear_done', 'select_board', 'delete_board'])
          .optional()
          .describe('操作类型；省略时自动根据参数推断，空参默认 view'),
        boardId: z
          .string()
          .max(96)
          .optional()
          .describe('任务板 ID；务必使用当前会话 Conversation ID，实现按会话严格隔离'),
        conversationId: z
          .string()
          .max(96)
          .optional()
          .describe('所属会话 ID；省略 boardId 时自动作为该会话专属 boardId'),
        workspace: z
          .string()
          .max(80)
          .optional()
          .describe('所属工作区或项目名（如 my-web-app、backend-api、docs-site）'),
        title: z.string().max(160).optional().describe('任务板标题'),
        summary: z.string().max(400).optional().describe('任务目标简述或副标题'),
        replaceItems: z
          .boolean()
          .optional()
          .describe('set_board 时是否替换旧条目（默认 true，同 ID 保留耗时且自动保留未完成的用户手动步骤）'),
        items: z
          .array(TaskItemInputSchema)
          .max(200)
          .optional()
          .describe('建板或全量同步时的步骤列表'),
        updates: z
          .array(TaskItemUpdateSchema)
          .max(200)
          .optional()
          .describe('增量更新步骤数组（可一次将旧步标 done 并把新步标 in_progress）'),
        itemId: z.string().max(96).optional().describe('单步快捷更新时的步骤 ID'),
        status: StatusEnum.optional().describe('单步快捷更新时的目标状态'),
        note: z.string().max(2000).optional().describe('单步快捷更新时的备注说明'),
        group: z.string().max(80).optional().describe('单步快捷更新时的分组名'),
        files: FilesSchema,
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: '任务进度' },
            { type: 'global', title: '任务进度' },
          ],
        },
      },
    },
    async (args = {}, extra = {}) => {
      try {
        const input = args && typeof args === 'object' ? args : {};
        if (input.boardId !== undefined && input.boardId !== '' && !sanitizeIdentifier(input.boardId, 96)) {
          return makeErrorResult('无效的 boardId：仅允许字母、数字及 ._:@/- 字符，且不可使用保留字');
        }
        if (
          input.conversationId !== undefined &&
          input.conversationId !== '' &&
          !sanitizeIdentifier(input.conversationId, 96)
        ) {
          return makeErrorResult('无效的 conversationId：仅允许字母、数字及 ._:@/- 字符，且不可使用保留字');
        }

        const convId = sanitizeIdentifier(input.conversationId, 96) || extractMetaConversationId(extra);
        const explicitBoardId = sanitizeIdentifier(input.boardId, 96);
        const effectiveBoardId = explicitBoardId || convId;

        const trajectoryViewOpts = {
          includeSearchBlob: false,
          maxBytes: TRAJECTORY_MAX_BYTES,
        };

        let action = input.action;
        if (!action) {
          if (Array.isArray(input.items) && input.items.length > 0) {
            action = 'set_board';
          } else if (
            (Array.isArray(input.updates) && input.updates.length > 0) ||
            input.itemId
          ) {
            action = 'upsert_items';
          } else {
            action = 'view';
          }
        }

        if (action === 'set_board') {
          let view = store.setBoard(
            {
              boardId: effectiveBoardId,
              conversationId: convId,
              workspace: input.workspace,
              title: input.title,
              summary: input.summary,
              items: input.items || [],
              replaceItems: input.replaceItems !== false,
            },
            Date.now(),
            trajectoryViewOpts
          );
          const alerts = store.consumeUserChangesForAi(view.activeBoardId);
          if (alerts.length > 0) {
            view = store.getView(view.activeBoardId, Date.now(), {
              strict: true,
              ...trajectoryViewOpts,
            });
          }
          return makeToolResult(view, '已更新任务板', alerts);
        }

        if (action === 'upsert_items') {
          if (!effectiveBoardId) {
            return makeErrorResult('更新步骤进度必须提供 boardId 或 conversationId，禁止隐式修改其他会话看板');
          }
          const list = Array.isArray(input.updates) ? input.updates.slice(0, 200) : [];
          if (input.itemId && list.length < 200) {
            list.push({
              id: input.itemId,
              status: input.status,
              note: input.note,
              group: input.group,
              files: input.files,
            });
          }
          let view = store.upsertItems(
            {
              boardId: effectiveBoardId,
              conversationId: convId,
              workspace: input.workspace,
              title: input.title,
              summary: input.summary,
              updates: list,
            },
            Date.now(),
            trajectoryViewOpts
          );
          const alerts = store.consumeUserChangesForAi(view.activeBoardId);
          if (alerts.length > 0) {
            view = store.getView(view.activeBoardId, Date.now(), {
              strict: true,
              ...trajectoryViewOpts,
            });
          }
          return makeToolResult(view, '已刷新步骤进度', alerts);
        }

        if (action === 'clear_done') {
          if (!effectiveBoardId) {
            return makeErrorResult('清空已完成项需要提供明确的 boardId 或 conversationId');
          }
          const view = store.clearDone({ boardId: effectiveBoardId }, Date.now(), trajectoryViewOpts);
          if (view.boardMissing) {
            return makeErrorResult(`未找到目标任务板（boardId=${effectiveBoardId}），未执行清空`);
          }
          return makeToolResult(view, '已清空已完成项');
        }

        if (action === 'select_board') {
          if (!effectiveBoardId) {
            return makeErrorResult('切换任务板需要提供明确的 boardId');
          }
          const view = store.selectBoard({ boardId: effectiveBoardId }, Date.now(), trajectoryViewOpts);
          if (view.boardMissing) {
            return makeErrorResult(`未找到目标任务板（boardId=${effectiveBoardId}）`);
          }
          return makeToolResult(view, '已切换任务板');
        }

        if (action === 'delete_board') {
          if (!effectiveBoardId) {
            return makeErrorResult('删除任务板必须提供明确的 boardId，禁止隐式删除其他会话看板');
          }
          const view = store.deleteBoard({ boardId: effectiveBoardId }, Date.now(), trajectoryViewOpts);
          if (view.boardMissing) {
            return makeErrorResult(`未找到目标任务板（boardId=${effectiveBoardId}），未执行删除`);
          }
          return {
            content: [
              {
                type: 'text',
                text: `已删除任务板（boardId=${effectiveBoardId}），当前剩余 ${view.boards.length} 个任务板。`,
              },
            ],
            structuredContent: view,
          };
        }

        // Default: view — any call without an explicit boardId/conversationId is treated as unbound entrypoint (zero leakage & zero cross-board ack consumption)
        const isUnboundView = !effectiveBoardId;
        let view = store.getView(effectiveBoardId || null, Date.now(), {
          conversationId: convId || null,
          strict: !isUnboundView,
          emptyEntrypoint: isUnboundView,
          ...trajectoryViewOpts,
        });
        let alerts = [];
        if (!isUnboundView && !view.boardMissing && view.activeBoardId) {
          alerts = store.consumeUserChangesForAi(view.activeBoardId);
          if (alerts.length > 0) {
            view = store.getView(view.activeBoardId, Date.now(), {
              strict: true,
              ...trajectoryViewOpts,
            });
          }
        }
        return makeToolResult(view, '', alerts);
      } catch (err) {
        console.error('[task-progress] task_progress error:', err?.message || err);
        return makeErrorResult(err?.isUserError ? err.message : '任务进度操作失败，请稍后重试');
      }
    }
  );

  // 3. App-only interactive tool (hidden from model, called by UI via app.callServerTool)
  registerAppTool(
    server,
    'app_task_progress_action',
    {
      title: '任务面板交互操作',
      description: '仅限前端面板调用的实时落盘操作（排序/编辑/四态/就地加步/折叠/置顶/撤销）',
      inputSchema: {
        action: z.enum([
          'refresh',
          'refresh_all',
          'select_board',
          'toggle_item',
          'set_item_status',
          'add_item',
          'update_item',
          'reorder_item',
          'delete_item',
          'toggle_group',
          'collapse_completed_groups',
          'toggle_pin_board',
          'clear_done',
          'delete_board',
          'clear_completed_boards',
          'undo_last',
        ]),
        boardId: z.string().max(96).optional(),
        allowGlobal: z.boolean().optional(),
        itemId: z.string().max(96).optional(),
        targetItemId: z.string().max(96).optional(),
        targetGroup: z.string().max(80).optional(),
        direction: z.enum(['up', 'down']).optional(),
        placement: z.enum(['before', 'after']).optional(),
        position: z.enum(['start', 'end']).optional(),
        status: StatusEnum.optional(),
        group: z.string().max(80).optional(),
        title: z.string().max(160).optional(),
        note: z.string().max(2000).optional(),
        files: FilesSchema,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args = {}) => {
      try {
        const {
          action,
          boardId,
          allowGlobal,
          itemId,
          targetItemId,
          targetGroup,
          direction,
          placement,
          position,
          status,
          group,
          title,
          note,
          files,
        } = args && typeof args === 'object' ? args : {};

        if (boardId !== undefined && boardId !== '' && !sanitizeIdentifier(boardId, 96)) {
          return makeErrorResult('无效的 boardId');
        }

        let view;
        switch (action) {
          case 'select_board':
            view = store.selectBoard({ boardId });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在或已被删除');
            break;
          case 'toggle_item':
            view = store.toggleItemStatus({ boardId, itemId });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在');
            break;
          case 'set_item_status':
            view = store.toggleItemStatus({ boardId, itemId, status });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在');
            break;
          case 'add_item':
            view = store.addItem({ boardId, title, group, note, status, files, position });
            break;
          case 'update_item':
            view = store.updateItem({ boardId, itemId, title, group, note, status, files });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在');
            break;
          case 'reorder_item':
            view = store.reorderItem({ boardId, itemId, direction, targetItemId, placement, targetGroup });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在');
            break;
          case 'delete_item':
            view = store.deleteItem({ boardId, itemId });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在');
            break;
          case 'toggle_group':
            view = store.toggleGroupCollapsed({ boardId, group });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在');
            break;
          case 'collapse_completed_groups':
            view = store.collapseCompletedGroups({ boardId });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在');
            break;
          case 'toggle_pin_board':
            view = store.togglePinBoard({ boardId });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在');
            break;
          case 'clear_done':
            view = store.clearDone({ boardId });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在');
            break;
          case 'delete_board':
            view = store.deleteBoard({ boardId });
            if (view.boardMissing) return makeErrorResult('目标任务板不存在或已被删除');
            break;
          case 'clear_completed_boards':
            view = store.clearCompletedBoards({ keepBoardId: boardId || null });
            break;
          case 'undo_last':
            view = store.undoLast({ boardId: boardId || null, allowGlobal: Boolean(allowGlobal) });
            if (!view.undoApplied) {
              return makeErrorResult('没有可撤销的操作或已超过撤销时限');
            }
            break;
          case 'refresh_all':
            view = store.getView(boardId || null, Date.now(), {
              strict: Boolean(boardId),
              allowGlobalUndo: true,
              includeSearchBlob: true,
            });
            break;
          case 'refresh':
          default:
            // Unbound aux_pane refresh must NEVER pull another conversation's board into the empty sidebar
            view = store.getView(boardId || null, Date.now(), {
              strict: Boolean(boardId),
              emptyEntrypoint: !boardId,
              includeSearchBlob: false,
            });
            break;
        }
        return makeToolResult(view);
      } catch (err) {
        console.error('[task-progress] app_task_progress_action error:', err?.message || err);
        return makeErrorResult(err?.isUserError ? err.message : '操作失败，请重试');
      }
    }
  );

  return server;
}

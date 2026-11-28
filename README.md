# 实时任务进度（`task-progress`）

适用于 **Google Antigravity**（Windows / macOS / Linux）的本地可视化实时任务清单与多会话进度总控台插件，基于 **MCP Apps（SEP-1865 + Antigravity 扩展）** 构建，支持开箱即用零依赖启动。

## 核心特性

- **按会话严格隔离（右侧辅助栏 `aux_pane`）**：
  - 每个对话独立绑定专属 `boardId`（`Conversation ID`），空参打开绝不跨窗口泄漏隔壁会话内容；
  - 支持通过拖拽手柄同组/跨阶段排序与 `↑`/`↓`（键盘 `Alt+↑`/`Alt+↓`）微调，同时保持标题与备注文本自由划选复制；
  - 支持原地编辑标题/阶段/状态/备注/关联文件、阶段头 `+` 就地插单（插最前/插末尾）、`Ctrl/Cmd+Enter` 快捷保存与 `Esc` 取消；
  - 表单编辑保护：AI 后台推送与定时同步绝不打断或冲毁正在输入的表单和中文 IME 拼写。
- **用户插单防冲掉 + AI 自动知晓闭环**：
  - 用户手动添加的未完成步骤在 AI 重建清单时自动保留；
  - AI 下次调用 `task_progress` 时回执自动附带用户改动提醒，并同步清除「待 AI 知晓」状态；也支持一键将变更挂载到下一条消息上下文。
- **多会话全局总控台（左侧边栏 `global`）**：
  - 静默自动同步、支持看板置顶、中文友好的实时关键词检索、工作区与状态筛选、批量清理全部 100% 已完成旧板；
  - 自动感知宿主能力，在不支持侧栏文件视图的全局视图中自动将文件标签降级为「一键复制路径」。
- **安全与工程底座**：
  - 严格本地路径白名单：拒绝 UNC/SMB 远程路径（防 Windows Net-NTLM 泄漏）、设备路径、`..` 穿越与非法协议，统一跨平台编码构造安全 `file:///` URI；
  - 跨进程排他文件锁 + 原子临时文件替换（`0o700` 目录 / `0o600` 文件）+ 区分瞬态 IO 错误与真 JSON 损坏（绝不因锁冲突误清全库）+ 原型污染防护；
  - 显式声明最小权限 CSP（零外联）与 `permissions: {}`，内建 1 MiB trajectory 体积预算守卫与间接 Prompt Injection 数据边界隔离；
  - 完整接入 Antigravity 宿主主题语义变量（`--color-*` / `--font-sans`），亮/暗双模式均达 WCAG AA 对比度，内置极窄侧栏响应式布局与 `prefers-reduced-motion` 无障碍支持。

## 快速安装（跨平台零依赖开箱即用）

本仓库已预构建跨平台单文件服务端（`server/dist/server.mjs`）与单文件 UI（`server/dist/app.html`），需本机安装 **Node.js >= 18.18.0**。

### Windows (PowerShell)
```powershell
git clone https://github.com/Leosheepzhz/task-progress.git "$env:USERPROFILE\.gemini\config\plugins\task-progress"
```

### macOS / Linux
```bash
git clone https://github.com/Leosheepzhz/task-progress.git "$HOME/.gemini/config/plugins/task-progress"
```

克隆完成后，Antigravity 会自动发现插件（无需额外执行 `npm install`）：
- 在 Antigravity **Customizations（自定义 → 插件）** 中确认 `task-progress` 已开启；
- 点击对话右侧辅助栏 `+` 菜单选择 **任务进度**，或在左侧边栏打开全局 **任务进度** 总控台。

## 常见问题与排障

- **macOS / Linux 从桌面图标启动时提示找不到 `node`**：GUI 应用有时不加载 nvm/fnm/volta 的 shell `PATH`。请在终端运行 `which node` 获取绝对路径，并在本地 `mcp_config.json` 中将 `"command": "node"` 替换为该绝对路径。
- **更新插件后刷新 MCP 服务**：在 Antigravity **MCP Servers** 设置中重启 `task-progress_task_progress` 即可加载新版本。
- **数据存储位置**：默认持久化在 Antigravity 分配的 `${PLUGIN_DATA}/boards.json`（回退为 `~/.gemini/config/plugin-data/task-progress/boards.json`），纯本地存储，绝不上传任何数据。
- **卸载**：在 Antigravity **Customizations** 页面停用或卸载，或直接删除上述插件目录。

## 开发、构建与测试

如需修改源码并重新打包：

```bash
cd server
npm ci
npm run build
npm test
```

## License

[MIT](./LICENSE) © 2026 [Leosheepzhz](https://github.com/Leosheepzhz)

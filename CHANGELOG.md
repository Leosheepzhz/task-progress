# Changelog

## 1.4.0 (2026-11-28)

### Commercialization & Packaging
- Added MIT `LICENSE`, `.gitignore`, complete `plugin.json` metadata (`author`, `homepage`, `repository`), and cross-platform `README.md`.
- Added zero-dependency single-file server bundling (`server/dist/server.mjs`) alongside single-file UI (`server/dist/app.html`) so users can clone and run directly without `npm install`.
- Removed all hardcoded local paths and private workspace identifiers across code, rules, docs, and tests.

### Local & Network Security
- Added shared `server/path-safety.mjs` enforcing strict local path allowlisting (blocks UNC/SMB paths, device paths, `..` traversal, non-empty `file://` hosts, and unsafe protocols) on both backend and frontend.
- Hardened `TaskBoardStore` with cross-process exclusive file locking, symlink rejection (`lstatSync`), atomic `wx` temp writes without `copyFileSync` fallback, POSIX `0o700`/`0o600` permissions, transient IO vs. `SyntaxError` separation, prototype-pollution reviver, strict field allowlist normalization, `collapsedGroups` bounds, board-scoped undo, and 30-day TTL cleanup for unpinned completed boards.
- Declared explicit restrictive `_meta.ui.csp` & `permissions: {}` and hardened `<script>`/`<style>`/`<!--` escaping in `build-ui.mjs`.
- Locked down `TASK_PROGRESS_APP_HTML` behind explicit dev opt-in and directory boundary checks with graceful fallback HTML.
- Added 1 MiB trajectory byte-budget guard, empty entrypoint privacy isolation, standard `isError: true` tool error responses, and structured data boundaries for `app.sendMessage`.

### UX & Visual Polish
- Adopted Antigravity Host Style Variables (`--color-*`, `--font-sans`) with WCAG AA contrast across light/dark themes, soft semantic shadows, and zero Dark FOUC on light hosts.
- Fixed Chinese IME composition loss in global search, protected active edit/add forms from background refreshes, added `callServerTool` concurrency queue & stale-response guard, and preserved drafts on submission failure.
- Added responsive `@media (max-width: 360px)` layout for narrow side panes, handle-only drag to restore text selection, full keyboard/ARIA accessibility (`:focus-visible`, `Alt+↑/↓`, `Ctrl/Cmd+Enter`, `Escape`), hover-pause undo toast, long-note/multi-file folding, and initial loading skeleton.

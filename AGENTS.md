## Agent 工程技能配置

### Issue Tracker

本仓库使用 GitHub Issues（`sadlll/dingtalk-docs-skill`）管理任务与规格说明。详见 `docs/agents/issue-tracker.md`。

### Triage 标签

使用默认的 5 个标准 Triage 标签（`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`）。详见 `docs/agents/triage-labels.md`。

### 领域文档

采用单上下文（single-context）布局：根目录 `GLOSSARY.md` + `docs/adr/`。详见 `docs/agents/domain.md`。

### 开发与排障导航

- 评估或规划新的钉钉文档块、样式或能力缺口时，先读 `docs/research/dtdoc-vs-dingtalk-official-alignment.md` 对齐官方 OpenAPI、`dws` 与网页编辑器基线。
- 修改 `src/adapters/adoc/` 写侧 JSONML 结构或排查服务端丢块时，先读 `docs/adoc-jsonml-schema.md`。
- 修改内嵌白板（`src/adapters/adoc/whiteboard.ts`）或插件图元时，先读 `docs/adoc-jsonml-schema.md` §6.2 与 `tests/fixtures/whiteboard-stage-golden.json`，用 `dtdoc whiteboard preview --svg-out` 做离线几何预检，修改后执行 `npm run check` 刷新全局 `dtdoc` 并在 `.env.local` 沙盒文档验证前端渲染。
- 首次克隆本仓库后可执行 `git config core.hooksPath .githooks` 启用本地提交前守门钩子。
- 提交或审校 PR 前运行 `npm run check`；代码审校判断标准见 `CODING_STANDARDS.md`。
- 需对真实钉钉服务端做只读或沙盒写入回归时，在本地 gitignored `.env.local` 配置 `DTDOC_SMOKE_DOC`（参考 `.env.example`），分别运行 `npm run smoke:live` 或 `npm run smoke:live:write -- --allow-write`。

## Agent 工程技能配置

### Issue Tracker

本仓库使用 GitHub Issues（`sadlll/dingtalk-docs-skill`）管理任务与规格说明。详见 `docs/agents/issue-tracker.md`。

### Triage 标签

使用默认的 5 个标准 Triage 标签（`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`）。详见 `docs/agents/triage-labels.md`。

### 领域文档

采用单上下文（single-context）布局：根目录 `GLOSSARY.md` + `docs/adr/`。详见 `docs/agents/domain.md`。

### 开发与排障导航

- 修改 `src/adapters/adoc/` 写侧 JSONML 结构或排查服务端丢块时，先读 `docs/adoc-jsonml-schema.md`。
- 提交或审校 PR 前运行 `npm run check`；代码审校判断标准见 `CODING_STANDARDS.md`。
- 需对真实钉钉服务端做只读或沙盒写入回归时，在本地 gitignored `.env.local` 配置 `DTDOC_SMOKE_DOC`（参考 `.env.example`），分别运行 `npm run smoke:live` 或 `npm run smoke:live:write -- --allow-write`。

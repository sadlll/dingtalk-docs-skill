# 补齐原子块级 CRUD、统一保留块防误删门禁并增强只读可观测性

针对真实 AI Agent 编辑中暴露的“无法删除冗余块与空行、无法将多段一次性合并替换为表格、保留块黑盒不可辨识而被迫退回整篇覆写”等问题，参考钉钉官方 CLI（`dws`）及文档块 OpenAPI 的操作形态，确立以下三项边界决策：

1. **在统一 `doc update` 管线下补齐原子块级 CRUD，并坚持严格 Fail-Fast**：在既有 `append`、`replace`、`overwrite` 基础上，新增定点插入 **`insert`**（`--position before|after` 必填，允许无损锚定 **保留块** 而无需 `--force`）与批量块级删除 **`delete`**（支持逗号分隔/重复 `--block-id`、`--start-block-id`/`--end-block-id` 闭区间或单块 `--match`，拒绝附带内容参数，不设人为 50 条数量上限），并扩展 **`replace`** 支持 `--start-block-id`/`--end-block-id` 连续闭区间原子替换。所有多块操作均在单次 WebSocket `/s/delta` 事务内原子提交并回读校验；任一目标块缺失即整体拒绝（Fail-Fast），且禁止删空整篇文档（必须至少保留 1 个顶层 **文档块**）。
2. **将保留块防误删门禁统一覆盖至全部破坏性更新模式**：凡 `delete` 或 `replace` 命中任意 **保留块（Opaque Block）**，正式写入前一律硬性拦截并返回新错误码 **`OPAQUE_BLOCK_PROTECTED`**（退出码 `4`，`details.affectedOpaqueBlocks` 携带完整块 ID、子类型与摘要），必须经 `--dry-run` 预览与用户确认后显式传 `--force --yes` 才放行；`overwrite` 继续保留既有错误码 `UNSUPPORTED_OVERWRITE_RISK` 以维持向后兼容。由此让 AI 能够定点清除已确认不需要的卡片，而不必动用高风险整篇覆写。
3. **增强保留块只读摘要与空段落显式标示，继续拒绝原始 JSONML 写入入口**：在保持 **保留块** 受保护边界不变的前提下，于 `doc read` 的结构化 `blocks[]` 与 Markdown 占位符中补充细分子类型（`opaqueSubtype`）与截断在约 100 字符内的可读摘要（`opaqueSummary`），优先覆盖 Hetu 插件卡片、复杂表格、媒体/链接卡片及含评论/脚注锚点块；同时在 `doc read --with-ids` 中为空段落显式标记 `empty:true`，便于 AI 精准识别并批量删除多余空行。

## 备选方案

- **照搬官方 `dws` 的 Best-Effort 批量删除（跳过不存在的 `blockId` 继续删其余块）**：在 AI 协同编辑场景下，目标 `blockId` 缺失通常意味着文档已被他人改动或参数拼错，半成功执行会破坏一致性；Fail-Fast 与乐观锁 `revision` 配合更安全。
- **另起 `dtdoc doc block delete/update/insert` 独立子命令树**：会分裂现有单一 Golden Route 与 `--revision`/`--dry-run`/`--yes`/`--force` 安全写入管线，增加 AI 记忆与路由出错成本。
- **效仿官方 `dws` 开放 `--content-format jsonml` 原始协议写入入口**：违背 [ADR-0003](./0003-lossless-rich-blocks-and-text-diagram-first.md) 的无损白名单边界，易诱发 AI 编造未验证的私有 JSONML 结构导致文档损坏。
- **允许 `delete` 删空整篇文档并由 CLI 自动补插空段落**：模糊“删除”与“整篇重写”的语义边界，且提高误删整篇正文的风险；显式拒绝并引导改用 `overwrite` 更清晰。
- **引入通用 `--mode batch` JSON 补丁 DSL**：表达力更强但要求 AI 手拼复杂嵌套 JSON，易出语法错误且不利于可读性审核；`insert` + 区间 `replace` + 多块 `delete` 已覆盖绝大多数局部编辑高频场景。

## 影响

- **更新模式（Update Mode）** 扩展为五种（`append` / `insert` / `replace` / `delete` / `overwrite`），[GLOSSARY.md](../../GLOSSARY.md) 已同步更新术语边界。
- 面向 AI 的典型多步整理（如多段合并为表格、清理多余空行与无关示例块）可由十余次串行往返收敛为 1–2 次原子提交，并大幅减少被迫触碰整篇 `overwrite` 的场景。
- 新增 `OPAQUE_BLOCK_PROTECTED` 错误码（退出码 `4`）以及 `doc read` 中的 `opaqueSubtype` / `opaqueSummary` / 空段落 `empty:true` 标记均为增量向后兼容扩展，不破坏既有单块替换、追加与整篇覆写契约。

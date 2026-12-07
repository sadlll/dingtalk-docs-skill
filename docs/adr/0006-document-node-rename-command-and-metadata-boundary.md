# 独立 `doc rename` 子命令修改文档标题，与正文更新模式及修订版本解耦

针对 AI Agent 无法通过 `dtdoc` 修改钉钉 **文档标题（Document Title）**、被迫退回浏览器自动化并导致超时的问题，承接 [ADR-0001](./0001-web-session-http-first-with-playwright-fallback.md)、[ADR-0002](./0002-single-document-node-scope-first.md) 与 [ADR-0005](./0005-structured-writable-opaque-blocks-and-pure-protocol-boundary.md)，确立以下边界决策：

1. **新增独立子命令 `dtdoc doc rename`，不并入 `doc update`**：命令形态固定为 `dtdoc doc rename <url|nodeId> --title <newTitle> [--expected-title <oldTitle>] [--dry-run] [--yes]`（仅具名参数 `--title`，不接受第二位置参数）。**文档标题** 属于 **文档节点** 元数据，与正文块级 **更新模式（Update Mode）** 职责分离，避免正文 WebSocket 与元数据 HTTP 合并导致的两阶段非原子部分成功，也不污染块级返回结构。
2. **以可选 `--expected-title` 做标题级乐观锁，不复用正文 `Revision`**：按 [GLOSSARY.md](../../GLOSSARY.md)，**修订版本（Revision）** 专指正文内容状态；改名场景改用可选 `--expected-title <oldTitle>` 执行精确匹配 CAS 校验，不匹配即拒绝并返回 `REVISION_CONFLICT`（退出码 `4`，附 `expectedTitle` / `currentTitle`），无需额外 `--force` 开关（无条件覆盖时省略 `--expected-title` 即可）。
3. **统一写门禁、输入规范化与同名幂等语义**：保持与 `doc update` 一致的 `--dry-run` 预检、强制 `--yes`（缺失报 `CONFIRMATION_REQUIRED`）与写后纯 HTTP 回读核验（不一致报 `WRITE_VERIFICATION_FAILED`）。新标题自动 `trim()` 首尾空白；空串、换行/控制字符及超长值在发网前 Fail-Fast 报 `INVALID_ARGUMENT`（服务端命名校验拒绝亦映射为 `INVALID_ARGUMENT`）。执行顺序固定为：本地校验 → 纯 HTTP 读取与 `adoc` 检查 → `--expected-title` 校验 → `--dry-run` 预览 → 同名 No-op 直接幂等返回（`applied: false`、`unchanged: true`，零写请求且不触发 `CONFIRMATION_REQUIRED`）→ `--yes` 门禁 → 纯 HTTP 改名 → 纯 HTTP 回读核验。
4. **坚持 100% 纯 HTTP 准入、双空间兼容与首期 `adoc` 范围**：正式编码前须经真实 **网页会话** 在**知识库**与**个人文档空间**两类沙盒节点上通过纯 HTTP 协议探针实测验证，拒绝将 Playwright 引入日常改名链路；首期继续限定仅支持 **文字文档（`adoc`）**（非 `adoc` 节点报 `UNSUPPORTED_CONTENT_TYPE`），与 [ADR-0002](./0002-single-document-node-scope-first.md) 的单一内容类型边界保持一致。

## 备选方案

- **并入 `doc update --mode rename` 或作为 `doc update --title` 附加参数**：前者会破坏 **更新模式** 专指正文块级变更的语义与输出契约；后者允许单次命令同时改正文与改标题，会引入“正文 WS 成功但改名 HTTP 失败”的半成功状态。
- **复用正文 `--revision` 做改名乐观锁**：正文编辑与标题修改相互独立，复用 `--revision` 会因他人编辑正文而误拦截改名，且在服务端改名不递增正文 `revision` 时无法检测并发改名。
- **免 `--yes` 直接改名或引入 Playwright 兜底**：前者破坏全 CLI 统一的写操作确认纪律；后者违背 [ADR-0001](./0001-web-session-http-first-with-playwright-fallback.md) 的日常零浏览器定位并复现浏览器超时痛点。
- **首期放开对非 `adoc` 文档节点（`axls` / `able` / `amind` 等）改名**：会撕裂“能读能改的内容类型一致”的产品边界；底层若为节点级接口，后续接入其他 **内容适配器** 时可自然复用。

## 影响

- [GLOSSARY.md](../../GLOSSARY.md) 新增 **文档标题（Document Title）** 术语，明确区分节点元数据标题与正文 `# H1` 标题块。
- 复用既有标准错误码体系（`INVALID_ARGUMENT`、`REVISION_CONFLICT`、`CONFIRMATION_REQUIRED`、`UNSUPPORTED_CONTENT_TYPE`、`WRITE_VERIFICATION_FAILED` 等），无需新增错误码。
- 后续实施遵循“双空间纯 HTTP 协议探针实测 → 核心实现与单测 → `smoke:live:write` 纳入改名/回读/自动还原原标题闭环 → 同步更新 `SKILL.md` 与 `README.md`”的交付节奏。

# 代码评审标准（Coding Standards）

本文件面向代码审查阶段（Review），仅记录**无法由自动化检查完全替代的工程判断标准**。机械性校验（类型、单测、JSONML 结构不变式、开源安全扫描、`SKILL.md` 契约一致性）统一交由 `npm run check` 与 CI 执行，不在此重复罗列。

## 1. 钉钉 `adoc` JSONML 与协同操作必须有原生基线及真机渲染证据

- 凡在 `src/adapters/adoc/` 或协同写入路径新增/修改带可见渲染效果的 JSONML 标签、属性或 OT 操作（涵盖视觉插件 `init_we_plugin`、表格底色/边框、文字颜色/样式标记、高亮块、公式、锚点等），必须同时满足两项实测证据，并同步更新 `docs/adoc-jsonml-schema.md` 与 `tests/helpers/adoc-jsonml-validator.ts`：
  1. **原生 Web UI 采集基线优先**：先在真实钉钉网页编辑器中手工执行一次目标操作，读取服务端压缩后的 JSONML 确认权威键名与取值形态，以原生采集结果作为协议真源（切勿把猜测或历史遗留键名如 `tc.bgcolor` 当作写侧协议）。
  2. **真机压缩存活 + 双态渲染双验收**：在真实沙盒文档验证服务端快照压缩存活（`appliedDeltaCount === 0`），并在真实钉钉 Web 前端阅读态与编辑态经禁用缓存硬刷新后核验 DOM / 计算样式（如 `backgroundColor`、`color`、图元几何等）实际可见渲染。
- 本地 `FakeAlidocsServer` 仅用于离线回归；未验证的私有 JSONML 或 OT 形态必须先过上述真机双验收再合入。

## 2. 写后校验不得把未压缩增量当成最终落盘

- 修改 `src/doc/update-pipeline.ts` 或 `src/doc/http-reader.ts` 时，必须区分 `baseVersion`（服务端已压缩快照版本）与 `revision`（含本地折叠未压缩增量的逻辑版本）。
- 任何写后核验路径在 `appliedDeltaCount > 0` 时都应显式透出 `snapshotCompacted` 状态并保留等待复读机制，避免因服务端异步压缩丢块产生 `verified: true` 假阳性。

## 3. `SKILL.md` 交互契约与官方 `dws` 边界对齐

- 调整 `SKILL.md` 写入流程、错误恢复或确认门禁时，需核对是否符合“意图明确且无保留块损失/歧义时直接 `--yes` 落盘，仅高风险或边界未确认时展示简明摘要待确认”的官方 `dws` 交互原则，避免给日常编辑增加无谓的多轮确认往返。
- 涉及保留块（Opaque Block）删除或整篇覆写（`overwrite`）时，防误删门禁不可被弱化或绕过。

## 4. 开源仓库脱敏与零凭据边界

- 审校所有新增代码、测试夹具、文档、示例配置与提交信息，确认不包含真实钉钉文档链接/nodeId、公司内部域名或私网 IP、个人 Cookie、`doc_atoken`、`XSRF-TOKEN`、`accessToken` 或任何业务敏感原文。
- 涉及本地沙盒测试配置时，只允许通过 `.env.local`（已 gitignore）或运行时环境变量注入，仓库内仅保留无真实 ID 的 `.env.example`。

## 5. 术语与 ADR 一致性

- 对外文案、错误消息、CLI 字段注释与文档应与根目录 `GLOSSARY.md` 术语保持一致，架构边界变更需核对 `docs/adr/` 是否需要同步记录决策。

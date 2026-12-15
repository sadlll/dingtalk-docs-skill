# 原地表格单元格合并与拆分

现有 `dtdoc` 读侧与 [ADR-0007](./0007-inline-update-and-rich-table-fidelity.md)、[ADR-0008](./0008-in-place-table-styling.md) 均已识别并保真既有合并单元格，但写侧缺少对单元格跨度（`rowSpan`/`colSpan`）的写入能力，导致「合并一级目录」「横向合并分组表头」等高频场景无入口可用，甚至诱发 Agent 在能力受限时擅自改写表格行结构。决定继续坚持语义化高保真原地操作主路线（暂不开放裸写任意 JSONML 通道），在 `doc update` 下新增独立窄模式 `--mode table-merge`，以纯协议（HTTP + 原生 WebSocket）对既有表格执行原地 **表格合并（Table Merge）**（横向、纵向、矩形合并与拆分还原为 `1×1`），维持 **复杂内容保真** 与压缩快照三态核验，并同步收紧 `SKILL.md` 的能力受限禁私自降级纪律。

## 核心设计契约

- **范围与对称定位**：聚焦对既有表格（涵盖普通简单表格与复杂 **保留块** 表格，排除 `sr: true` 分栏布局）原地执行合并（`merge`）与拆分（`split`），形成可逆闭环；新建带合并单元格的表格继续沿用 [ADR-0008](./0008-in-place-table-styling.md) 策略（先以标准 GFM 写简单表格，再原地合并与着色），不新增声明式富表格建表 DSL。独立于 `table-style` 与未来规划的增删行列（`table-rows`），确保 `table-merge` 全程不改变可见网格 `rowCount × columnCount` 维度，使批内行列坐标保持不变。
- **CLI 与批量规则**：使用 `dtdoc doc update <url|nodeId> --mode table-merge --block-id <tableBlockId>`，经统一 `<内容来源>`（`--content` / `--content-file` / `stdin`）传入声明式 JSON 规则列表 `{"rules": [...]}`，复用 `table-style` 的 1-based 可见坐标对象：
  - `merge`：`{ "action": "merge", "range": { "startRow", "endRow", "startColumn", "endColumn" }, "contentPolicy"?: "fail" | "concat" | "keep-top-left" }`
  - `split`：`{ "action": "split", "cell": { "row", "column" } }`
  多条规则按声明顺序在内存网格上依次规划（支持单次原子批量合并多组一级目录，及先 `split` 后 `merge` 重组），最终合并为一次原子 WebSocket 提交；整体无结构与内容变化时短路返回 `noOp: true`（不发增量、不递增 **修订版本**）。
- **几何边界与定位规则**：
  - `merge` 选区部分横穿既有合并单元格时，预检一律 Fail-Fast 返回 `INVALID_ARGUMENT` 并列出冲突合并格坐标与跨度（零静默扩散）。
  - `merge` 选区完整包含既有合并单元格时，允许一步直接吸收并合并为更大的目标矩形；若目标 `range` 恰好等于单个既有合并单元格，则短路为无变化（`no-op`）；若 `range` 为 `1×1` 单格，Fail-Fast 返回 `INVALID_ARGUMENT`。
  - `split` 严格按 1-based 左上角 `cell` 坐标定位（点中合并格内部非左上角坐标时阻断并提示左上角坐标；点中已是 `1×1` 的普通单元格时短路为 `no-op`）；拆分后原内容全部保留在左上角单元格，新拆出的其余单元格生成空段落。
- **非空合并内容策略**：
  - 被合入的非左上角单元格全部为空时，默认直接合并。
  - 一旦任一被合入的非左上角单元格非空，默认阻断（`contentPolicy: "fail"`），要求调用方显式声明：
    - `concat`：按行优先顺序将非空单元格的内部块（段落、列表、富文本、链接、公式与批注/脚注锚点）依次无损拼入左上角单元格；若左上角为空而后续格非空，自动剔除左上角空占位段落避免首行空行。
    - `keep-top-left`：仅保留左上角单元格内容，丢弃其余合入格内容，并在 `--dry-run` 明确列出所有将被丢弃单元格的坐标与文本预览（适配「一级目录」连续重复值去重合并）。
- **底色继承、保留块归类与 `--force` 风险门禁**：
  - 合并时结果单元格底色（`fill`）与对齐属性以左上角单元格为准，若被合入格存在不同自定义底色则在 `--dry-run` 的 `warnings` 中提示；拆分带底色合并格时，新拆出格的底色继承行为以钉钉网页端原生拆分沙盒实测结果为准并固化入契约。
  - `split`、非左上角全空的 `merge` 以及 `contentPolicy: "concat"` 均不丢弃内容：`affectsOpaqueBlocks: false`，操作复杂表格无需 `--force`（沿用 `--dry-run` + `--revision <rev> --yes` 与三态压缩快照核验）。
  - `contentPolicy: "keep-top-left"` 仅丢弃普通纯文本/基础行内格式时 `affectsOpaqueBlocks: false`（`--dry-run` 显式展示被丢弃预览）；若被丢弃的非左上角单元格内含图片、公式、批注锚点（`commentIds`）、脚注（`refs`）或其他保留元素，则标记 `affectsOpaqueBlocks: true`，要求显式 `--force --yes`（或改用 `concat`）。
  - 简单表格合并后自动归类为复杂表格（**保留块**）；当全表合并单元格全部拆回 `1×1` 且无自定义着色、多块或保留元素时，清理残留 `vMerge` 与尾部多余零宽占位 `tc`，自动恢复为可无损 GFM 往返的普通简单表格。
- **Skill 能力受限禁私自降级护栏**：同步收紧 `SKILL.md` 纪律——凡遇工具不支持的能力（无论表格结构、边框、列宽还是其他块边界），Agent 必须立即暂停并向用户说明能力边界与可选方案，严禁未经用户明确授权私自改写文档或表格结构作降级替代。

## 备选方案

- **开放原始 JSONML 块级写入通道以一揽子对齐官方 `dws`**：虽然能快速覆盖 `colSpan`/`rowSpan`、列宽、边框与分栏等全部底层属性，但钉钉 `adoc` 服务端快照压缩对 `vMerge: "continue"`、尾部零宽占位 `tc`、Slate 内联边界与 `tc.fill` 等隐式不变式极为严苛，让 Agent 直接手拼 JSONML 极易引发服务端压缩静默丢块或整表覆盖丢失既有底色与批注锚点，违背 `dtdoc` 原地 **复杂内容保真** 的核心定位，故暂不采用。
- **合并非空单元格时默认直接走 `concat` 或 `keep-top-left`**：默认 `concat` 会在「合并一级目录」连续重复项场景下静默拼出多行重复文字；默认 `keep-top-left` 则会在两格内容不同时静默丢弃用户数据。默认阻断并要求显式声明策略同时避免两类静默副作用。
- **将合并/拆分并入 `table-style` 或宽泛的 `table-structure` 模式**：与样式维度混放会模糊 `tableStyleChange` 预检语义；与未来增删行列混放会在同一批次内引入行号漂移复杂度，且过早绑定未实测协议的增删行列 Schema，故拆为独立窄模式 `--mode table-merge`。
- **新增声明式富表格建表 DSL**：与 [ADR-0008](./0008-in-place-table-styling.md) 一致，先写 GFM 再原地合并/着色即可覆盖新建场景，避免多维护一套复杂建表语法。

## 影响与实施验收

- **先沙盒探针再编码**：按 [adoc-jsonml-schema.md](../adoc-jsonml-schema.md) 要求，先在本地 `.env.local` 沙盒录制并验证钉钉网页端原生横向合并、纵向合并、矩形合并、二次包含合并与拆分的真实 WebSocket 增量（含 `vMerge: "continue"`、尾部零宽占位 `tc` 及拆分带底色格表现），确认压缩快照（`baseVersion === revision`、`appliedDeltaCount === 0`）保留表格与未触及格 UUID 且网页阅读态/编辑态硬刷新渲染正常，沉淀脱敏样本后再实现写侧与本地增量折叠器。
- **契约与回归同步**：更新 `src/doc/delta-folder.ts`、`src/adapters/adoc/`、`src/doc/modes/`、CLI 帮助、`SKILL.md`、`references/visual-blocks.md` 及离线/沙盒回归测试，覆盖横向/纵向/矩形合并、批量一级目录合并、部分横穿阻断、完整包含吸收、`fail`/`concat`/`keep-top-left` 内容策略、含保留元素丢弃触发 `affectsOpaqueBlocks: true`、`split` 还原简单表格与压缩快照三态核验。

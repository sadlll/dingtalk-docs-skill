# 富文本块与受控视觉块（`/tp`、`/bb`、`/nt`、`/lct`、`/lxt`）参考指南

## 一、四类双向无损富文本块（`ADR-0003`）

标准 Markdown 与钉钉原生块双向无损往返；复杂块自动归为**保留块（Opaque Block）**受防误删保护：

| 富文本块 | 推荐 Markdown 语法 | 边界与降级规则 |
|---|---|---|
| 简单表格（`table`） | 标准 GFM 表格：表头 + `\| --- \|` 分隔行 + 数据行；支持行内格式、行内公式、`<br>` 换行与 `\\|` 转义 | 自动估算列宽并加粗表头；含合并单元格、自定义底色或自定义文字颜色、单元格多块/保留元素或分栏（`sr: true`）的表格保持为保留块（清除全部自定义着色并将合并单元格全部拆回 `1×1` 且满足白名单后自动回归简单表格） |
| 文本绘图（`text_diagram`） | ```` ```mermaid ```` 围栏代码块（flowchart / sequence / state / class / er / gantt） | 默认写入钉钉原生文本绘图卡片；纯代码展示用 ```` ```text ````；已有画布型流程图（`/lct`）保持为保留块 |
| 简单高亮块（`callout`） | Markdown Alert：`> [!NOTE]`、`> [!TIP]`、`> [!IMPORTANT]`、`> [!WARNING]`、`> [!CAUTION]` | 支持多段落、列表、行内格式与公式，按语义映射底色；普通 `> ...` 为标准引用；嵌套图片/复杂表格等保留元素时整块降级为保留块 |
| 数学公式 | 行内 `$...$`（首尾无空白）与独立公式段 `$$...$$` | 自动跳过普通货币与孤立 `$`（`$100`、`\$`）；可用于段落、简单表格单元格与简单高亮块 |

## 二、受控写入视觉块（`ADR-0005`）

经统一 `dtdoc doc update`（`insert` / `append` / `replace`）写入；因不可与纯 Markdown 100% 双向无损往返，落盘后仍归为**受保护的保留块**：

### 1. 本地 PNG 内联图片（`img`，`/tp`）

- **语法**：独立段落仅放置一张本地图片：`![alt](./path.png)`（支持 `<path with spaces>` 与可选标题，禁止与普通文字混排在同一段落）。
- **路径解析**：`--content-file` 相对 Markdown 文件目录解析；`--content` / `stdin` 相对当前工作目录（`cwd`）解析。
- **写前校验与门禁**：本地校验 PNG 魔数、`IHDR` 像素宽高与体积上限（`20 MiB`）；**禁止远程 `http://` / `https://` / `data:` URL**（Fail-Fast 返回 `INVALID_ARGUMENT`）。
- **上传与回读**：`--dry-run` 仅本地预检（**零上传**、零 WS）；`--yes` 后走纯 HTTP 两步直传并回读核验 `src` 与 `resourceId`。

### 2. 声明式内嵌白板（`card`，`/bb`）

- **语法**：顶层围栏代码块 ```` ```dingtalk-whiteboard ```` 或别名 ```` ```whiteboard ````，输入高层声明式 JSON：
  - 顶层字段：`schemaVersion`（`"1.0"`）、`layout`（`"swimlane"` | `"flow"`）、`title`、`subtitle`、`footer`、`height`（300–1200 整数）、`lanes`（`[{ id, title, color? }]`）、`stages`（`[{ id, title }]`）、`nodes`（`[{ id, label, laneId?, stageId?, kind? }]`）、`edges`（`[{ from, to, label?, style?: "solid" | "dashed", color? }]`）。
  - 节点样式：`kind` 为 `start` | `end` | `action` | `decision`；`label` 支持 `\n` 双行排版（首行主标题、次行副说明）。
  - 泳道排版：内嵌表格列头与 `流程环节` 行列自适应、`stage_cell_*` 透明边框配合贯穿全表的横向虚线分隔线及上下通道避障，连线自动正交避障并绑定 `ArrowMarker` 箭头。
  - `swimlane` 可选 `groups`（`[{ id, title, startLaneId, endLaneId, startStageId, endStageId }]`）。范围按 `lanes` 和 `stages` 的声明顺序计算，包含起止列和行。起止相同表示一列或一行。未知 ID、反转区间、重复分组 ID 或同一节点落在多个框内均返回带字段路径的 `INVALID_ARGUMENT`。
  - `swimlane` 可选 `showGridLines`（布尔值，默认 `true`）。设为 `false` 后隐藏布局生成的表格框线和分隔线。预览时逐项核对区域框范围、附注、节点所在列、连线方向和图例。
  - 在钉钉白板编辑态，拖动框外顶部的原生框架标题会带动框内节点。单独拖动节点时，连线锚点跟随节点。框内标题用于文档阅读态展示。
- **离线预检与画布留白校准**：
  - 写前优先执行 `dtdoc whiteboard preview --content-file <path> --svg-out <preview.svg>`（或 `doc update --dry-run`），零网络校验规格并读取返回的 `stageWidth`、`stageHeight` 与 `recommendedHeight`（`Math.round(762 * stageHeight / stageWidth)`，用于在标准阅读列宽下保持四周留白对称）。
  - 检查导出 SVG 的节点折行、虚线分隔与箭头标签后，再以 `recommendedHeight` 更新规格并提交线上写入。
- **读取与摘要**：`doc read --with-ids` / `--format json` / `--summary` 自动识别为 `opaqueSubtype: "whiteboard"`，并将标题、泳道、阶段、节点文案提取为 `opaqueSummary`。

#### 脱敏拓扑示例

将以下 JSON 保存为 `topology.json`，运行 `dtdoc whiteboard preview --content-file topology.json --svg-out topology.svg`。用于 `doc update` 时，把同一份 JSON 放进顶层 `dingtalk-whiteboard` 围栏。

```json
{
  "layout": "swimlane",
  "title": "脱敏网络拓扑",
  "footer": "图例：箭头表示请求流向，区域框表示网络边界。",
  "showGridLines": false,
  "lanes": [
    { "id": "entry", "title": "入口" },
    { "id": "relay", "title": "中转" },
    { "id": "target", "title": "目标" }
  ],
  "stages": [
    { "id": "request", "title": "请求链路" },
    { "id": "notes", "title": "环境说明" }
  ],
  "groups": [{
    "id": "cloud",
    "title": "云侧边界",
    "startLaneId": "relay",
    "endLaneId": "target",
    "startStageId": "request",
    "endStageId": "notes"
  }],
  "nodes": [
    { "id": "entry", "label": "请求入口", "laneId": "entry", "stageId": "request" },
    { "id": "relay", "label": "云侧中转", "laneId": "relay", "stageId": "request" },
    { "id": "target", "label": "目标云服务", "laneId": "target", "stageId": "request" },
    { "id": "site", "label": "公司现场网", "laneId": "entry", "stageId": "notes" },
    { "id": "legacy", "label": "联通云存量环境", "laneId": "entry", "stageId": "notes" }
  ],
  "edges": [{ "from": "entry", "to": "relay" }, { "from": "relay", "to": "target" }]
}
```

### 3. 声明式内嵌脑图（`card`，`/nt`）

把示例保存为 `mindmap.md`，按主技能的安全写入流程预检和提交。

````markdown
```dingtalk-mindmap
{"schemaVersion":"1.0","root":{"text":"发布计划","children":[{"text":"准备","children":[{"text":"核对清单"}]},{"text":"发布"}]}}
```
````

- 一个顶层围栏承载一棵树。`schemaVersion` 为 `"1.0"`，每个主题须有非空白 `text`，可选 `children` 数组按声明顺序排列。叶子可省略 `children`。钉钉负责排版。
- 用 `dtdoc doc read '<nodeId>' --format json --omit-raw` 核验 `data.blocks[]` 中 `opaqueSubtype: "mindmap"` 的块。在 `mindmap.root` 核对文字、父子关系和同级顺序。缺少 `mindmap` 字段时，仍以该块的 `blockId` 定位保留块。

### 4. 声明式原生画布流程图（`card`，`/lct`）

- 使用顶层 `dingtalk-flowchart` JSON 围栏，`schemaVersion` 为 `"1.0"`。字段包括 `lanes: [{ id, text }]`、`nodes: [{ id, laneId, type, text }]`、`edges: [{ source, target, label? }]`。节点类型为 `start`、`action`、`decision` 或 `end`。[三泳道示例](../README.md#4-原生画布流程图lct)
- 泳道按声明顺序排列。泳道与节点的 ID 必须唯一，连线端点须引用已声明的节点。CLI 生成布局，并在 `addedBlocks[].flowchart` 预览泳道、节点归属和带标签的端点。
- 用 `dtdoc doc read '<nodeId>' --format json --omit-raw` 核验 `opaqueSubtype: "flowchart"` 块的 `flowchart` 字段。网页原生编辑器可调整泳道、移动节点和修改分支。CLI 写入使用 `insert`、`append` 或整块 `replace`。

### 5. 声明式内嵌路线图（`card`，`/lxt`）

用 [路线图示例](../README.md#5-内嵌路线图lxt) 构造 Markdown 顶层的 `dingtalk-roadmap` 围栏，通过 `insert`、`append` 或 `replace` 提交。核对 `--dry-run` 的 `data.addedBlocks[].roadmap`，写后用 `doc read --format json --omit-raw` 核对 `data.blocks[].roadmap` 中的输入时区、阶段、事项和全局里程碑。网页端保存的日期在回读时按输入时区解释。

## 三、表格单元格内替换

先用 `dtdoc doc read "<nodeId>" --with-ids --format json` 找到顶层表格的 `blockId`。根据可见网格确认行和列，均从 1 开始。合并单元格使用左上角的行、列。预检返回 `data.inlineChange` 中的表格块 ID、行列和前后文字。

```bash
dtdoc doc update "<nodeId>" --mode inline --block-id "<tableBlockId>" \
  --row 2 --column 3 --match "12 月 12 日" --content "12 月 15 日" --dry-run

# 将 12 换成预检返回的 data.baseRevision
dtdoc doc update "<nodeId>" --mode inline --block-id "<tableBlockId>" \
  --row 2 --column 3 --match "12 月 12 日" --content "12 月 15 日" --revision 12 --yes
```

原文须在指定单元格内唯一命中，范围须落在一个段落的同一文本 span 内，并采用统一样式。替换继承默认、加粗、斜体、删除线或单线下划线样式，支持这些样式的组合。输入为非空单行纯文本。触及链接、批注或脚注锚点，或无法确定表格网格时，预检会阻断并给出原因。

段内替换保留表格及子项 UUID、合并范围、底色、其他单元格和改动范围外的行内对象。收到 `verificationStatus: "pending"` 时，只读核对压缩快照的正文与非主文档部件指纹。可比对整张表的 `raw` 和 `data.inlineChange.expectedRaw` 定位表格差异。见 [段内更新的回读核验](error-recovery.md#段内更新的回读核验)。

## 四、表格着色（`--mode table-style`）

适用于对既有普通表格或复杂保留块表格（排除 `sr: true` 分栏布局）执行「整行置灰」「表头着色」「状态标色」「清除底色/文字颜色」等原地着色操作（`ADR-0008`）。

1. **先读结构化表格元数据**：运行 `dtdoc doc read "<nodeId>" --format json --omit-raw`，从目标表格块的 `table` 字段直接读取 `rowCount`、`columnCount` 与各单元格的 1-based 可见坐标（`row`/`column`/`rowSpan`/`colSpan`）、`textPreview`、`background`、`textColor`/`textColors`/`hasMixedTextColors`。
2. **编写声明式 JSON 规则并预检/提交**：

```bash
# 1. 预检（表头蓝底蓝字 + 第 2 行整行置灰 + 单格任意十六进制字色）
dtdoc doc update "<nodeId>" --mode table-style --block-id "<tableBlockId>" \
  --content '{"rules":[{"row":1,"background":"blue","textColor":"blue"},{"row":2,"background":"gray","textColor":"gray"},{"cell":{"row":3,"column":2},"textColor":"#123456"}]}' \
  --dry-run

# 2. 使用预检返回的 data.baseRevision 确认提交（操作复杂表格无需 --force）
dtdoc doc update "<nodeId>" --mode table-style --block-id "<tableBlockId>" \
  --content '{"rules":[{"row":1,"background":"blue","textColor":"blue"},{"row":2,"background":"gray","textColor":"gray"},{"cell":{"row":3,"column":2},"textColor":"#123456"}]}' \
  --revision 12 --yes

# 3. 清除整表全部底色与文字颜色（无其他复杂特性时自动回归普通简单表格）
dtdoc doc update "<nodeId>" --mode table-style --block-id "<tableBlockId>" \
  --content '{"rules":[{"range":{"startRow":1,"endRow":3,"startColumn":1,"endColumn":3},"background":"none","textColor":"none"}]}' \
  --revision 13 --yes
```

- **目标定位与多规则合并**：每条规则需且仅需指定 `cell: { row, column }`、`row`、`column` 或 `range: { startRow, endRow, startColumn, endColumn }` 之一（1-based 可见网格），并至少指定 `background` 或 `textColor` 之一。多条规则按声明顺序合并为单次原子提交；后声明规则仅覆盖显式指定的色维，省略维度保持不变。目标无实际色值变化时短路返回 `noOp: true`（零 WS、不递增修订版本）。
- **颜色双轨输入**：
  - 7 组内置语义色（取自钉钉原生调色板，浅底色 + 可读前景色）：`gray`（`#F5F6F7` / `#646568`）、`blue`（`#E8F2FE` / `#1564DC`）、`green`（`#ECF9F0` / `#0F7B6C`）、`yellow`（`#FFF3CE` / `#7F6100`）、`orange`（`#FEF6E9` / `#C65A14`）、`red`（`#FEF3F3` / `#BB2626`）、`purple`（`#F0EBF7` / `#6940A5`）。
  - 任意 `#RRGGBB` 十六进制色值（自动规范为大写），以及 `"none"` 显式清除对应维度。
- **合并单元格、空单元格与富文本边界**：
  - 单格命中合并格非左上角，或行/列/区间选区仅部分横穿合并格时，预检直接阻断并列出冲突合并格坐标与跨度；完整覆盖合并格或显式命中合并格左上角时正常生效。
  - 文字颜色统一作用于格内文本叶子，完整保留加粗、斜体、删除线、单线下划线、多段落、列表、批注/脚注锚点、`inlineCode`、公式（`tag`）与链接地址（`a.href`；钉钉原生渲染会将链接内文字色同步应用到 `<a>` 元素）。
  - 空单元格设置底色正常生效，设置/清除文字颜色则跳过并在 `--dry-run` 与 `tableStyleChange.warnings` 明确提示；若全部目标均被跳过且无有效变更则短路为 `noOp: true`。
  - 单元格已有混合文字颜色时，`--dry-run` 回显 `before.textColors` 与 `before.hasMixedTextColors`，支持整格统一覆盖或按段精确清除。
- **三态核验与保留块升格**：仅设置文字颜色或底色的简单表格写后自动升格为带「自定义着色」摘要的保留块；清色后满足白名单时自动恢复为普通简单表格。写后核验遵循三态语义（`verified` / `pending` / `WRITE_VERIFICATION_FAILED`），见 [回读核验](error-recovery.md#段内更新的回读核验)。

## 五、表格合并（`--mode table-merge`）

适用于对既有普通表格或复杂保留块表格（排除 `sr: true` 分栏布局）原地执行「横向合并表头」「纵向合并一级目录」「矩形区域合并」「批量多组合并」「同批先拆后合重组」与「拆分还原为 `1×1`」（`ADR-0009`）。全程保持可见网格 `rowCount × columnCount` 维度不变；新建带合并单元格的表格先以标准 GFM 写简单表格，再原地执行 `table-merge` / `table-style`。

1. **先读结构化表格元数据**：运行 `dtdoc doc read "<nodeId>" --format json --omit-raw`，从目标表格块的 `table` 字段读取 `rowCount`、`columnCount` 与各物理单元格的 1-based 可见坐标（`row`/`column`/`rowSpan`/`colSpan`）、`textPreview` 及 `background`。
2. **编写声明式 JSON 规则并预检/提交**：

```bash
# 1. 预检：一次原子提交内同时横向合并表头 + 纵向合并重复一级目录（keep-top-left）+ 矩形无损拼接（concat）
dtdoc doc update "<nodeId>" --mode table-merge --block-id "<tableBlockId>" \
  --content '{"rules":[{"action":"merge","range":{"startRow":1,"endRow":1,"startColumn":2,"endColumn":3}},{"action":"merge","range":{"startRow":2,"endRow":4,"startColumn":1,"endColumn":1},"contentPolicy":"keep-top-left"},{"action":"merge","range":{"startRow":5,"endRow":6,"startColumn":2,"endColumn":3},"contentPolicy":"concat"}]}' \
  --dry-run

# 2. 使用预检返回的 data.baseRevision 确认提交（无损/纯文本丢弃均无需 --force）
dtdoc doc update "<nodeId>" --mode table-merge --block-id "<tableBlockId>" \
  --content '{"rules":[{"action":"merge","range":{"startRow":1,"endRow":1,"startColumn":2,"endColumn":3}},{"action":"merge","range":{"startRow":2,"endRow":4,"startColumn":1,"endColumn":1},"contentPolicy":"keep-top-left"},{"action":"merge","range":{"startRow":5,"endRow":6,"startColumn":2,"endColumn":3},"contentPolicy":"concat"}]}' \
  --revision 12 --yes

# 3. 同批先 split 后 merge 重组（单次原子提交）
dtdoc doc update "<nodeId>" --mode table-merge --block-id "<tableBlockId>" \
  --content '{"rules":[{"action":"split","cell":{"row":2,"column":1}},{"action":"merge","range":{"startRow":2,"endRow":3,"startColumn":1,"endColumn":1},"contentPolicy":"keep-top-left"}]}' \
  --revision 13 --yes

# 4. 全表拆回 1×1（无自定义着色、多块与保留元素时自动回归普通简单表格）
dtdoc doc update "<nodeId>" --mode table-merge --block-id "<tableBlockId>" \
  --content '{"rules":[{"action":"split","cell":{"row":1,"column":2}},{"action":"split","cell":{"row":2,"column":1}}]}' \
  --revision 14 --yes
```

- **规则结构与顺序编排**：通过 `<内容来源>`（`--content` / `--content-file` / `stdin`）传入 `{"rules": [...]}`，多条规则按声明顺序在内存网格上依次规划，最终合并为一次原子 WebSocket 提交；整批无结构与内容变化时短路返回 `noOp: true`（零 WS、不递增修订版本）：
  - `merge`：`{ "action": "merge", "range": { "startRow", "endRow", "startColumn", "endColumn" }, "contentPolicy"?: "fail" | "concat" | "keep-top-left" }`
  - `split`：`{ "action": "split", "cell": { "row", "column" } }`
- **坐标与几何边界（1-based 可见网格）**：
  - `merge` 选区为 `1×1` 单格或越界时 Fail-Fast 返回 `INVALID_ARGUMENT`；部分横穿既有合并单元格时直接阻断并在 `details.conflictCells` 列出冲突合并格坐标与跨度（零静默扩散）；完整包含既有合并单元格时一步吸收为更大目标矩形；选区恰好等于单个既有合并单元格时短路为单条 `no-op`。
  - `split` 严格按 1-based 左上角 `cell` 定位：点中合并格内部非左上角坐标时阻断并提示左上角坐标；点中已是 `1×1` 单元格时短路为 `no-op`。拆分后原内容保留在左上角单元格，新拆出的其余单元格含空占位段落。
- **非空合并内容策略（`contentPolicy`）**：
  - 被合入的非左上角单元格全空时，无需指定策略直接合并。
  - 任一被合入非左上角单元格非空时，**默认 `fail` 阻断**（返回 `INVALID_ARGUMENT` 及 `details.nonEmptyCells`），须显式声明：
    - `concat`：按行优先顺序将非空格内部块（段落、列表、富文本、链接、公式、批注/脚注锚点）无损移入左上角单元格；若左上角原为空格且合入了非空块，自动剔除左上角空占位段落避免首行空行。
    - `keep-top-left`：仅保留左上角单元格内容，丢弃其余合入格内容，并在 `--dry-run` 的 `tableMergeChange.droppedCells` 列出所有被丢弃单元格的坐标与文本预览（适配「一级目录」重复项去重合并）。
- **`--force` 风险门禁与严格 `--revision` 乐观锁**：
  - `split`、非左上角全空的 `merge`、`concat` 以及仅丢弃普通纯文本/基础行内格式的 `keep-top-left` 均保持 `affectsOpaqueBlocks: false`，**操作复杂表格无需 `--force`**。
  - 仅当 `keep-top-left` 丢弃的单元格内含图片、公式、批注锚点（`commentIds`）、脚注（`refs`）或其他保留元素时，才置 `affectsOpaqueBlocks: true` 并返回 `OPAQUE_BLOCK_PROTECTED` 阻断，需改用 `concat` 或确认后传 `--force --yes`。
  - `--yes` 正式提交必须携带 `--revision <baseRevision>`，且执行严格乐观锁校验（**`--force` 不可绕过 `--revision` 校验**）。
- **底色继承、带底色拆分与简单表格回归**：
  - 合并结果底色与对齐以左上角为准；被合入格含不同自定义底色时在 `tableMergeChange.warnings` 提示。
  - 拆分带底色合并格遵循钉钉网页端原生拆分实测行为：现代全矩阵（`hidden: true`）表格 `split` 仅恢复 `rowSpan: 1, colSpan: 1` 并移除 `hidden`，不改写各物理 `tc.fill`（因此在网页端对已合并格统一填色后拆出全格同色，而对原不同底色单元格先合后拆则各格保留自身原底色）；历史 `vMerge: "continue"` 表格在全表拆回 `1×1` 时自动清理残留 `vMerge` 与尾部零宽空占位 `tc`。
  - 简单表格合并后自动归类为带「含合并单元格」摘要的保留块；全表合并单元格全部拆回 `1×1` 且无自定义着色、单元格多块或保留元素时，自动回归 `opaque: false` 的普通简单表格。写后核验遵循三态语义（`verified` / `pending` / `WRITE_VERIFICATION_FAILED`），见 [回读核验](error-recovery.md#段内更新的回读核验)。

## 六、块级修订与保留块门禁

- **修订已有表格/绘图/高亮块/公式段落**：先 `dtdoc doc read <url|nodeId> --with-ids` 获取 `blockId` 与最新 `revision`，再以完整 Markdown 执行整块 `dtdoc doc update <url|nodeId> --mode replace --block-id <id> --revision <rev> --content-file <path> --dry-run`，确认后 `--yes` 提交。
- **锚定与替换保留块（含复杂表格、`/tp`、`/bb`、`/nt`、`/lct`、`/lxt`）**
  - 以保留块作为 `--mode insert --block-id <id> --position before|after` 锚点时**无需 `--force`**。
  - 对已有保留块执行 `replace` / `delete` 将触发 `OPAQUE_BLOCK_PROTECTED`，对含保留块的文档执行 `overwrite` 将触发 `UNSUPPORTED_OVERWRITE_RISK`；须向用户展示影响摘要并获明确确认后再带 `--force --yes` 提交。

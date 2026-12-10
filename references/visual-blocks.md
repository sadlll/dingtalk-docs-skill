# 富文本块与受控视觉块（`/tp`、`/bb`、`/nt`、`/lct`、`/lxt`）参考指南

## 一、四类双向无损富文本块（`ADR-0003`）

标准 Markdown 与钉钉原生块双向无损往返；复杂块自动归为**保留块（Opaque Block）**受防误删保护：

| 富文本块 | 推荐 Markdown 语法 | 边界与降级规则 |
|---|---|---|
| 简单表格（`table`） | 标准 GFM 表格：表头 + `\| --- \|` 分隔行 + 数据行；支持行内格式、行内公式、`<br>` 换行与 `\\|` 转义 | 自动估算列宽并加粗表头；含合并单元格、自定义着色、单元格多块/保留元素或分栏（`sr: true`）的表格保持为保留块 |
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

## 四、块级修订与保留块门禁

- **修订已有表格/绘图/高亮块/公式段落**：先 `dtdoc doc read <url|nodeId> --with-ids` 获取 `blockId` 与最新 `revision`，再以完整 Markdown 执行整块 `dtdoc doc update <url|nodeId> --mode replace --block-id <id> --revision <rev> --content-file <path> --dry-run`，确认后 `--yes` 提交。
- **锚定与替换保留块（含复杂表格、`/tp`、`/bb`、`/nt`、`/lct`、`/lxt`）**
  - 以保留块作为 `--mode insert --block-id <id> --position before|after` 锚点时**无需 `--force`**。
  - 对已有保留块执行 `replace` / `delete` 将触发 `OPAQUE_BLOCK_PROTECTED`，对含保留块的文档执行 `overwrite` 将触发 `UNSUPPORTED_OVERWRITE_RISK`；须向用户展示影响摘要并获明确确认后再带 `--force --yes` 提交。

# 钉钉文字文档（`adoc`）实测 JSONML Schema 参考

本文档仅记录**经真实钉钉服务端写入与快照压缩（`baseVersion === revision`、`appliedDeltaCount === 0`）验证通过**的 `adoc` JSONML 结构与已知陷阱。新增或修改任何写侧 JSONML 节点前，必须先经真实沙盒文档压缩探针验证，再将规范样本沉淀到此处。

## 核心不变式（违反会导致服务端压缩时整块静默丢弃）

1. **禁止在内联元素中直接放原始字符串子节点**
   - 钉钉服务端快照压缩校验会直接**整块删除**包含非法内联子节点的顶层块（无论是 `p`、`h1..h6`、`table` 还是 `container`）。
   - `inlineCode` 与 `a` 内部文字必须包裹在 `["span", { "data-type": "text" }, ["span", { "data-type": "leaf", ...marks }, "..."]]` 中，并携带非空 `uuid`。
2. **Slate 内联边界文本节点不变式**
   - 当文本容器（`p`、`h1..h6`、`blockquote`、表格单元格内 `p`）包含非文本内联节点（`inlineCode`、`a`、`br`、`tag`）时：
     - 首尾必须是 `["span", { "data-type": "text" }, ...]`；
     - 任意两个非文本内联节点之间必须隔着至少一个 `["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]`。
3. **写后压缩延迟陷阱**
   - WebSocket `/s/delta` 返回 `ack` 后的数百毫秒内，HTTP `POST /api/document/data` 可能仍返回旧 `baseVersion` + 未压缩增量（`appliedDeltaCount > 0`）。此时本地 `foldDocumentDeltas` 会忠实折叠刚发出的未过滤操作，造成假阳性 `verified: true`。
   - 写后回读若见 `appliedDeltaCount > 0`，必须短暂等待复读以命中服务端压缩快照；真实协议验收必须以 `appliedDeltaCount === 0` 为准。
4. **节点 HTML `contentType` 提示**
   - 钉钉文字文档节点页面可能返回 `alidoc` 作为 `htmlContentType` 提示（与 `adoc` / `doc` / `word` / `application/x-alidocs-word` 同义），不得将 `/api/document/data` 瞬时 5xx 误判为 `UNSUPPORTED_CONTENT_TYPE`。

---

## 已实测通过的规范节点结构

### 1. 基础文本块与样式标记

```json
[
  "p",
  { "uuid": "<uuid>" },
  [
    "span",
    { "data-type": "text" },
    ["span", { "data-type": "leaf" }, "普通文本"],
    ["span", { "data-type": "leaf", "bold": true }, "加粗"],
    ["span", { "data-type": "leaf", "italic": true }, "斜体"],
    ["span", { "data-type": "leaf", "strike": true }, "删除线"]
  ]
]
```

> 实测结论：`span[data-type="leaf"]` 上直接写 `code: true` 无法渲染为行内代码，必须使用下方规范 `inlineCode` 元素。

### 2. 行内代码（`inlineCode`）

```json
[
  "inlineCode",
  { "uuid": "<uuid>" },
  [
    "span",
    { "data-type": "text" },
    ["span", { "data-type": "leaf" }, "v2.1"]
  ]
]
```

- 常见错误（**会导致整块被服务端静默丢弃**）：`["inlineCode", {}, "v2.1"]`。

### 3. 行内链接（`a`）

```json
[
  "a",
  { "href": "https://example.com/spec", "uuid": "<uuid>" },
  [
    "span",
    { "data-type": "text" },
    ["span", { "data-type": "leaf" }, "设计文档"]
  ]
]
```

- 常见错误（**会导致整块被服务端静默丢弃**）：`["a", { "href": "https://example.com/spec" }, "设计文档"]`。

### 4. 段内换行（`br`）

```json
[
  "br",
  { "type": "textWrapping" },
  [
    "span",
    { "data-type": "text" },
    ["span", { "data-type": "leaf" }, ""]
  ]
]
```

### 5. 四类无损富文本块（与 `ADR-0003` 一致）

- **简单表格**：`["table", { uuid, colsWidth, styleId, tblLook }, ["tr", { uuid, isTblHeader? }, ["tc", { uuid, colSpan: 1, rowSpan: 1 }, ["p", { uuid }, ...]]]]`
- **简单高亮块**：`["container", { subType: "colorBlocks", metadata: { bgcolor, ... }, uuid }, ...innerBlocks]`
- **文本绘图（Mermaid）**：主文档 `["card", { cardType: "hetu", height, metadata: { id: "<partId>", type: "application/x-alidocs-plugin-text-diagram" }, uuid }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]]` + 同包 `init_we_plugin` 插件 part。
- **数学公式**：主文档 `["tag", { tagType: "hetu", metadata: { id: "<partId>", type: "application/x-alidocs-plugin-formula" }, uuid }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]]` + 同包 `init_we_plugin` 插件 part。

### 6. 五类受控写入媒体与内嵌图形保留块（与 `ADR-0005` 一致，#25 实测通过）

以下五类结构均已通过 100% 纯 HTTP + 原生 WebSocket 写入、服务端快照压缩（`baseVersion === revision`、`appliedDeltaCount === 0`）与网页端硬刷新视觉渲染验收：

#### 6.1 本地 PNG 内联图片（`/tp`）

- **两步纯 HTTP 上传链路**：
  1. `GET /core/api/resources/1/sts_access_info`（请求头携带 `a-doc-key: <docKey>`、`a-token: <doc_atoken>`、`x-xsrf-token` 与网页会话 Cookie），获取 STS 凭据（`accessKeyId` / `accessKeySecret` / `securityToken`）、`callback` 模板以及 `resTypeToOssInfoMap["0"]`（`bucketName` / `endpoint` / `uploadPathPrefix`）。
  2. `PUT https://<bucketName>.<endpoint>/<uploadPathPrefix><uuid>.png`（Aliyun OSS V1 HMAC-SHA1 签名，`Content-Type: image/png`，携带 `x-oss-security-token`、`x-oss-date`、`x-oss-callback`（Base64 编码的 `sts.callback`）与 `x-oss-callback-var`（Base64 编码的 `{"x:resource_type":"12","x:sub_resource_type":"png","x:a_token":"<doc_atoken>","x:doc_key":"<docKey>","x:res_name":"<fileName>"}`））。OSS 执行钉钉回调后直接返回 `data.resourceId` 与 `data.resourceUrl`（`/core/api/resources/img/<opaqueToken>`）。
- **主文档 JSONML（遵守 Slate 内联边界不变式）**：

```json
[
  "p",
  { "uuid": "<blockUuid>" },
  ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  [
    "img",
    {
      "uuid": "<imgUuid>",
      "name": "diagram.png",
      "size": 405,
      "width": 240,
      "height": 120,
      "src": "/core/api/resources/img/<opaqueToken>",
      "extraData": {
        "resourceId": "<resourceId>",
        "metaData": {
          "size": 405,
          "originWidth": 240,
          "originHeight": 120,
          "format": "png",
          "ratio": 1
        }
      }
    },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]
  ],
  ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]
]
```

#### 6.2 内嵌白板（`/bb`，`application/x-alidocs-plugin-draw`）

- **主文档卡片**：`["card", { "cardType": "hetu", "height": 600, "metadata": { "id": "<partId>", "type": "application/x-alidocs-plugin-draw" }, "uuid": "<blockUuid>" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]]`（`metadata.id` 必须由客户端预先生成，与官方 `dws` 实测一致）。
- **伴随同包 `init_we_plugin`**：`payload.data.data` 为内嵌 `application/x-alidocs-package`（`main: "stage"`），包含：
  - `parts.stage`：`type: "application/x-alidocs-draw"`、外层 `version: 1`（整数）、`refs: {}`，以及 `data`（含 `id: "stage"`, `version: "2.0.0"`, `dpi: 96`, `width`, `height`, `themes` **非空数组** `[{ id: "default", colors, fonts, formats }]`, `masters: []`, `pages: [{ id: "page", type: "page", themeId: "default", ..., shapes: [...] }]`）。
  - **关键实测陷阱**：`parts.stage.data.themes` 必须是数组（不能是 `{ default: ... }` 对象）、`parts.stage.version` 必须为整数 `1`、`pages[0].themeId` 不可省略，且 `preferences`/`shape_update_info`/`shape_lock_info`/`shape_prompt_info`/`tags`/`font_metadata` 6 个元数据子包必须携带 `type: "application/x-alidocs-metadata"` 与 `version: 1`；否则钉钉前端会将整个白板判空并渲染为「白板内暂无内容，点击开始创作」。
- **已验证的 `pages[0].shapes` 三类图元**：
  - **泳道容器 `frame`**：`type: "frame"`, `sticky: -1`, `playOrder`, `titleHeight: 0`, `titleWidth: 0`, `x/y/width/height`, `fill`, `stroke`, `text`（空富文本 `rich-text`）。注：预览态下 `frame` 标题默认不常驻展示且编辑态可能浮现重复标题，泳道列头需额外放置顶部 `DMLPreset`（`geom: "rect"`）标题条以确保预览与编辑双态均清晰可读。
  - **跨行列区域框 `frame`（#40）**。框架、节点和连线以页面绝对坐标保存在同一 `pages[0].shapes` 列表。`frame.shapes` 是原生成员 ID 数组，包含阅读态标题、框内节点及两端均在框内的连线。拖动原生标题时，这些成员随框移动。跨框连线通过 `polyLine.from` / `to` 的节点 ID 继续绑定端点。纯 HTTP 压缩回读核对框架成员、标题、节点几何和连线锚点。
  - **节点图形与分隔线 `DMLPreset`**：`type: "DMLPreset"`, `geom: "rect" | "roundRect" | "diamond" | "line"`, `x/y/width/height`, `rectData: { x, y, width, height, angle: 0 }`, `fill`, `stroke`, 可选 `strokeWidth` / `strokeDash`（实测横向虚线行分隔线与阶段列左/底实线外框可使用 `geom: "line"` 配合零高度/零宽度包围盒与 `strokeDash: [5, 4]` / `[]`，置于 `frame` 与无边框 `stage_cell_*` 之上、`node_*` 之下即可贯穿全表），以及可选 `text: { default: { type: "rich-text", children: [{ type: "paragraph", horizontalAlign: "center", children: [{ text, fontSize, bold?, color: { id, type: "SolidColor", content: { value: "tx1", lumMod: 80 } } }] }], placeholder: { text: "双击输入内容" }, style: { padding: [4, 6], verticalAlign: "center" } }, "$schema": "1" }`。
  - **跨泳道连线 `polyLine`**：`type: "polyLine"`, 必须含外接包围盒 `x/y/width/height`、`fill: ""`、`stroke`（如 `"#334155"`）、`strokeDash`（实线 `[]` / 虚线 `[6, 4]`）、`throughPoints: [...]`（正交路径折点局部坐标）、`fromMarker: null`、`textOffset: { x: 0, y: 0 }`，`from` / `to` 按节点 ID 磁吸绑定 `{ id: "<shapeId>", index: 0|1|2|3, edgeRatio: 0.5, fallback: { x, y } }`（其中 `fallback` 为相对于连线自身 `(x, y)` 的局部坐标，`index`：`0`=上、`1`=右、`2`=下、`3`=左），箭头端点**必须为对象形式** `toMarker: { type: "ArrowMarker", id: "<markerId>", content: { size: 6 } }`（字符串 `"triangle"` 不会渲染箭头），以及可选富文本 `text`（与 `DMLPreset` 相同的 `rich-text` 结构，按 Spec #26 承载可选连线标签）。

下列片段摘自 #40 脱敏拓扑的纯 HTTP 压缩回读，省略富文本、样式和其他节点。`baseVersion === revision` 且 `appliedDeltaCount === 0`。

```json
[
  {
    "id": "group_frame_0", "type": "frame", "x": 440, "y": 110, "width": 600, "height": 250,
    "shapes": ["group_title_0", "node_1", "node_2", "node_5", "edge_1"]
  },
  { "id": "group_title_0", "type": "DMLPreset", "geom": "rect", "x": 448, "y": 112, "width": 52, "height": 17 },
  { "id": "node_1", "type": "DMLPreset", "geom": "roundRect", "x": 486, "y": 137, "width": 204, "height": 46 },
  {
    "id": "edge_0", "type": "polyLine", "x": 386, "y": 160, "width": 100, "height": 0,
    "from": { "id": "node_0", "index": 1, "edgeRatio": 0.5, "fallback": { "x": 0, "y": 0 } },
    "to": { "id": "node_1", "index": 3, "edgeRatio": 0.5, "fallback": { "x": 100, "y": 0 } }
  }
]
```

#### 6.3 内嵌脑图（`/nt`，`application/x-alidocs-plugin-mind`）

- **主文档卡片**使用 §6.2 相同的 `cardType: "hetu"`、客户端生成的 `metadata.id` 和空 `span` 文本叶子。脑图的 `metadata.type` 为 `"application/x-alidocs-plugin-mind"`，初始 `height` 为 `402`。
- **伴随 `init_we_plugin` 载荷**（纯声明式递归树，零坐标）：

```json
{
  "id": "<partId>",
  "type": "application/x-alidocs-plugin-mind",
  "version": 1,
  "data": {
    "data": {
      "id": "<mindId>",
      "sheets": [
        {
          "id": "sheet1",
          "title": "",
          "root": {
            "id": "<rootId>",
            "subject": "根主题",
            "state": 1,
            "seal": false,
            "encrypted": false,
            "children": [
              {
                "id": "<childId>",
                "subject": "子主题",
                "state": 1,
                "seal": false,
                "encrypted": false,
                "children": []
              }
            ]
          }
        }
      ],
      "syncTitle": false
    },
    "height": 400
  }
}
```

`children` 按主题顺序存储。CLI 写入时为每个主题生成 ID，叶子写为 `children: []`。压缩回读核对主题的 `subject`、有序的 `children` 和主题 ID，以识别同名主题的换序或跨父主题移动。

#37 使用 `dtdoc doc update --mode insert` 在沙盒写入三层主题树。纯 HTTP 回读确认卡片、整棵树和原有正文块在 `baseVersion === revision` 且 `appliedDeltaCount === 0` 时完整保留。钉钉网页阅读和编辑模式均渲染正常。网页中重命名主题、新增子主题并将原子主题移到另一父主题后，刷新与压缩回读均保留了修改后的树。

#### 6.4 内嵌路线图（`/lxt`，`application/x-alidocs-plugin-roadmap`）

- **主文档卡片**：`metadata.type = "application/x-alidocs-plugin-roadmap"`, `height: 369..700`。
- **伴随 `init_we_plugin` 载荷**：`payload.data` 含 `isWideScreen: false` 及 `diagramData`：
  - `laneGroups`: `[{ id, title, prevId, nextId, isCollapsed }]`（按 `prevId`/`nextId` 双向链表排序）
  - `lanes`: `[{ id, laneGroupId, prevId, nextId }]`（每个分组建议至少 3 条泳道）
  - `items`: `[{ id, laneId, theme, title, description, startTime, endTime }]`（`startTime`/`endTime` 为毫秒时间戳）
  - `markers`: `[{ id, title, timestamp }]`（红色垂直里程碑线，`timestamp` 为毫秒时间戳）

`dtdoc` 写入高度 `420`，在 `diagramData` 中设置 `timelineScale: "month"`，使网页显示日刻度与事项条。每个阶段按链表连接至少三条泳道，并在事项之后留一条空泳道供网页编辑。输入时区保存在 `payload.data.dtdocTimeZone`，与网页编辑的 `diagramData` 同属插件部件。CLI 用该时区将保存在原生事项和里程碑中的时间戳还原为日历日。原生网页以浏览器时区渲染时间戳。

**#38 沙盒压缩与 Chrome 验收**

`doc update` 定点插入并整块替换路线图。修订版本 161 的压缩快照（`baseVersion === revision`、`appliedDeltaCount === 0`）保留两个有序阶段、跨日事项、里程碑和时区，写后核对的 34 个顶层块全部匹配。分别用 `TZ=Asia/Shanghai` 和 `TZ=America/Los_Angeles` 启动独立 CLI 进程回读，均返回 `timeZone: "Asia/Shanghai"` 及下表日期。

| 字段 | 压缩快照毫秒值 | 上海 | 洛杉矶 |
| --- | ---: | --- | --- |
| 事项开始 | 1796893200000 | 2026-12-10 17:00 | 2026-12-10 01:00 |
| 事项结束 | 1797084000000 | 2026-12-12 22:00 | 2026-12-12 06:00 |
| 全局里程碑 | 1797249600000 | 2026-12-14 20:00 | 2026-12-14 04:00 |

Chrome 模拟上述两个时区并禁用缓存硬刷新后，事项都显示 12 月 10 日至 12 日。12 月的日刻度间距为 48 px，140 px 的事项条覆盖 10、11、12 日三个日格，里程碑红线对齐 14 日刻度中心。

在上海时区的网页编辑模式将事项拖入第二阶段并右移一天，日期随之变为 12 月 11 日至 13 日。通过项目日期控件再将日期改为 12 月 12 日至 15 日，并将全局里程碑改名并移至 12 月 16 日。硬刷新及切换到阅读模式后，第二阶段中的事项、日期和里程碑仍然可见。修订版本 164 的压缩快照保留了 `dtdocTimeZone: "Asia/Shanghai"`。起止和里程碑时间戳分别为 `1797004800000`、`1797350399999` 和 `1797350400000`，按上海时区换算为上述日期。两个独立 CLI 进程仍得到同一结果。洛杉矶网页按当地时区显示这次编辑后的日期，事项开始和里程碑各提前一天。

另通过 `append` 写入起止同为 12 月 12 日的事项，修订版本 165 的压缩快照保留该日和输入时区，写后核对的 35 个顶层块全部匹配。洛杉矶时区硬刷新后，网页显示 12 月 12 日至 12 日，44 px 的事项条占用 48 px 的单个日格。

#### 6.5 原生画布流程图（`/lct`，`application/x-alidocs-plugin-flowchart`）

- **主文档卡片**：`metadata.type = "application/x-alidocs-plugin-flowchart"`, `height: 402`。
- **伴随 `init_we_plugin` 载荷**：`payload.data.jsonData` 含 `mxGraphModel`、`mxCellList`（有序 cell ID 列表，含根 `c0` 与默认层 `c1`）与 `mxCellMap`：
  - **关键实测陷阱**：子 XML 元素 `<mxGeometry>` 在 `mxCellMap[cellId]` 中的键名**必须是 `"-0-mxGeometry"`**（由插件反序列化器按 `"-"` 分隔索引与标签名还原，直接写 `"mxGeometry"` 会导致所有节点坐标坍缩重叠在 `(0,0)`）。
  - 节点（`vertex: "1"`）使用 `"-0-mxGeometry": { x, y, width, height, as: "geometry" }`；连线（`edge: "1"`, `source`, `target`, 可选 `value` 分支标签）使用 `"-0-mxGeometry": { relative: "1", as: "geometry" }`。

**#39 泳道样本与压缩回读**

- 泳道容器和子泳道的 `style` 均含 `swimlane`。容器的 `parent` 指向默认层，子泳道的 `parent` 指向容器，流程节点的 `parent` 指向所属子泳道。实测列从左到右为产品、开发、测试，子泳道几何坐标相对于容器。网页跨泳道移动节点后，回读中的节点 `parent` 指向目标泳道。
- 跨泳道连线的 `parent` 指向共同泳道容器，`source` 和 `target` 指向节点。分支标签实测有两种存储方式。连线自身的 `value` 可存放标签，也可由 `parent` 指向连线的子 cell 存放标签。

以下是脱敏后的 `mxCellMap` 字段节选，ID 使用可读名称代替。

| cell | `parent` | `value` | `source` | `target` |
| --- | --- | --- | --- | --- |
| `pool` | `layer` | 流程图标题 | | |
| `product` | `pool` | 产品 | | |
| `development` | `pool` | 开发 | | |
| `test` | `pool` | 测试验收 | | |
| `decision` | `product` | 通过评审？ | | |
| `develop` | `development` | 进入开发 | | |
| `retest` | `test` | 补测 | | |
| `end` | `test` | 结束 | | |
| `yesEdge` | `pool` | 空 | `decision` | `develop` |
| `yesLabel` | `yesEdge` | 是 | | |
| `noEdge` | `pool` | 否 · 转补测 | `decision` | `retest` |

使用钉钉网页生成的原生样本验证了纯 HTTP + 原生 WebSocket 定点插入。单次提交包含卡片插入和同包 `init_we_plugin` 两项操作。快照压缩后，卡片与插件 part 完整保留，原有 30 个文档块通过保留校验（`baseVersion === revision === 141`，`appliedDeltaCount === 0`）。重新加载网页后，原生编辑器可重命名和加宽泳道、跨泳道移动节点、改写分支标签及改接端点。再次保存并重新加载后，压缩快照（`baseVersion === revision === 150`，`appliedDeltaCount === 0`）保留了加宽至 240 的「测试验收」泳道、移入其中的「结束」节点，以及改接到「补测」的「否 · 转补测」分支。

**正式 CLI 沙盒验收（#39）**

- 使用 `dtdoc doc update --mode insert` 定点插入三泳道、六节点、五条连线。修订版本 150 的纯 HTTP 预览返回两项计划操作。提交后，快照压缩回读满足 `baseVersion === revision === 151` 且 `appliedDeltaCount === 0`。卡片、流程图插件 part、原有 31 个文档块和 10 个插件 part 均通过核对。
- 网页硬刷新后，阅读态和原生编辑态均渲染三条泳道、六个节点和五条连线。在原生编辑器中将「测试」改名为「测试验收」并加宽（190 → 270），把「结束」从「开发」移入「测试验收」，将「否」改为「否 · 直接补测」，把该分支的目标从「测试验证」改接到「补测」。编辑器显示已保存。再次硬刷新后，网页与纯 HTTP 压缩回读一致（`baseVersion === revision === 156`，`appliedDeltaCount === 0`）。
- 使用 `--mode append` 追加另一张样本卡片。服务端确认修订版本 157，最初的 HTTP 回读仍包含一条未压缩增量（`baseVersion === 156`）。后续只读复查取得 `baseVersion === revision === 157`、`appliedDeltaCount === 0` 的压缩快照，卡片和插件 part 完整保留。
- 使用 `--mode replace` 替换刚追加的卡片。预览标出保留块风险，未传 `--force` 的提交返回 `OPAQUE_BLOCK_PROTECTED`。确认后替换，压缩快照（`baseVersion === revision === 158`，`appliedDeltaCount === 0`）完整保留新卡片和插件 part，并通过 32 个未命中的文档块与 11 个无关既有插件 part 的校验。追加和替换后的卡片均经网页刷新确认可渲染。

流程图写入在压缩快照核验通过后返回 `verified: true`。若 WebSocket 已确认提交但在有限次数复读后仍未取得压缩快照，则返回 `WRITE_VERIFICATION_FAILED` 和 `details.snapshotCompacted: false`。请稍后用 `dtdoc doc read` 只读复查，避免重复提交。


### 7. 段内文字与复杂表格单元格（#45）

协同增量发往主文档部件（`targetId` 为文档包的 `main`，`targetType` 为 `application/x-alidocs-word`，外层 `version: 1`）。局部文字操作的 `value` 使用 `v: 1`、`rt: "body"`。路径 `p` 从 JSONML `root` 开始按各级子节点的零基索引计算，跳过标签和属性对象，终点是 `span[data-type="text"]`。偏移 `o` 从这个 span 的文字开头算起，计入前面所有叶子的文字。

- **段尾追加。** 在最后一个文本 span 的末尾发出 `t: 2`，`txt` 为新增文字，`ms: []` 表示段落默认样式。样本的尾叶带斜体，压缩后新增文字成为同一 span 内的无标记叶，原尾叶继续保留斜体。
- **段内替换。** 在同一个 `/s/delta` 提交内，先发出 `t: 7` 删除 `txt` 中的原文，再在同一 `p` 和 `o` 发出 `t: 2` 插入新文字。两项操作均带目标文字的 `ms`。加粗样本使用 `[{"t":"bold","d":{}}]`，压缩后替换文字保留加粗。网页编辑器发出的加粗插入也使用相同的 `t: 2` 和 `ms` 形态。
- **复杂表格单元格替换。** 使用同一对操作，路径沿 `table → tr → tc → p → span[data-type="text"]`。样本命中可见第 1 行第 1 列的合并起点，保留了 `colSpan: 2`、`rowSpan: 2`、`bgcolor: "#FFF2CC"` 和后续行的 `vMerge: "continue"`。表格、行、单元格和段落的 UUID、其他单元格的正文与属性均一致。 该样本的 `colsWidth` 含三列，网页编辑器的 `colgroup` 也渲染三列。压缩后的起点行和续占位行各有一个额外的尾部空 `tc`，浏览器中宽度为零。可见坐标按三列网格计算，额外空单元格在结构核验中保留。

[脱敏协议样本](../tests/fixtures/adoc-inline-compaction.json) 收录了写前 JSONML、完整操作值、WebSocket `ack`、首次 HTTP 回读和压缩后的 JSONML。每次先从纯 HTTP 获得压缩的写前快照，写入后复读直至 `baseVersion === revision` 且 `appliedDeltaCount === 0`，再比对整棵正文树和其他文档部件。首次回读中的目标值可能来自本地增量折叠。

| 操作 | 写前修订版本 | 服务端确认 | 首次回读 `baseVersion / appliedDeltaCount` | 压缩回读 `baseVersion / appliedDeltaCount` |
| --- | ---: | ---: | --- | --- |
| 合并且着色的单元格替换 | 174 | 175 | 174 / 1 | 175 / 0 |
| 带链接及锚点的段尾追加 | 178 | 179 | 178 / 1 | 179 / 0 |
| 带链接及锚点的段内加粗替换 | 179 | 180 | 179 / 1 | 180 / 0 |

两次段落实测均保留段落 UUID、链接、其他文字及样式、独立叶子上的批注和脚注锚点。锚点 ID 来自沙盒探针。服务端将写入样本中的数组形态压缩为 `commentIds: {"value":[...]}` 和 `refs: {"value":[...]}`，两次更新都原样保留了这一结构。这里核验的是锚点在正文 JSONML 中的保真，浏览器能否打开对应批注或脚注未核验。

**已实测的无效形态。** 把 `t: 7` / `t: 1` 的文字操作指向 JSONML 字符串或其叶子、使用 `t: 6` / `t: 1` 删除并重插所测叶子，以及使用 `t: 1` 新增所测普通叶子，均收到 `ack`。修订版本 169 至 172 的纯 HTTP 压缩快照显示目标内容原样保留，预期变更均未生效。以上结果也列于脱敏样本。

补充样式探针在修订版本 183 和 185 确认斜体、删除线、单线下划线及同一叶子上的组合样式。两个压缩快照均满足 `baseVersion === revision`、`appliedDeltaCount === 0`，并与按目标文字修改后的整棵正文树和其他文档部件一致。斜体、删除线、单线下划线在 `ms` 中分别使用 `{"t":"italic","d":{}}`、`{"t":"strike","d":{}}`、`{"t":"underline","d":{}}`。加粗与这三项可以组合。单线下划线压缩为叶属性 `underline: {"value":"single"}`。脱敏样本收录两次回读和操作序列。

实测范围为单个文本 span 内的纯文本改动，覆盖默认样式追加、已验证样式的统一文字替换，以及合并并着色的单元格内默认样式替换。样本的改动范围避开链接、批注和脚注。跨 span、触及锚点及其他样式形态需独立取证。

### 8. 表格单元格底色与文字颜色（#50）

本节记录真实钉钉沙盒文档经纯 HTTP 读取、原生 WebSocket 协同增量提交、服务端快照压缩（`baseVersion === revision`、`appliedDeltaCount === 0`）与网页端阅读态/编辑态硬刷新渲染双验收后的表格着色协议规范，完整脱敏样本见 [adoc-table-style-compaction.json](../tests/fixtures/adoc-table-style-compaction.json)。

#### 8.1 单元格底色（`tc.fill` 与 `t: 9` `pr.data`）

- **真实生效属性键名是 `fill`，而非 `bgcolor`。** 实测表明，仅在 `tc` 上写 `bgcolor: "#FFF2CC"` 虽可保留在 JSONML 中，但钉钉网页端阅读态与编辑态均不渲染底色（`computedStyle.backgroundColor === "rgba(0, 0, 0, 0)"`）；钉钉原生调色板（`bi-toolbar-table-fill`）与网页渲染实际读取并渲染的是 `tc[1].fill`（`"#RRGGBB"` 十六进制字符串）。
- **原地设置底色（`t: 9`）。** 路径 `p` 指向目标 `tc`（`[tableBlockIndex, trIndex, tcIndex]`），属性必须包裹在 `pr.data` 与 `ppr.data` 中，并携带既有单元格属性（如 `uuid`、`colSpan`、`rowSpan`、`vMerge`）与 `ppr.type: "table-cell"`：

```json
{
  "t": 9,
  "p": [42, 0, 1],
  "pr": { "data": { "uuid": "<tcUuid>", "colSpan": 1, "rowSpan": 1, "fill": "#E8F2FE" } },
  "ppr": { "data": { "uuid": "<tcUuid>", "colSpan": 1, "rowSpan": 1 }, "type": "table-cell" },
  "v": 1,
  "rt": "body"
}
```

- **原地清除底色（推荐省略 `fill` 键）。** 在 `pr.data` 中省略 `fill` 键（`ppr.data` 保留原 `fill`），服务端压缩后会从 `tc[1]` 中**彻底删除** `fill` 属性，使无其他复杂特性的简单表格可干净回归纯简单表格 JSONML。
- **钉钉网页端清色残留兼容。** 钉钉网页编辑器点击「无颜色」时发出 `pr.data.fill = null`，压缩后会留下 `"fill": null`。读侧解析与白名单校验必须将 `fill: null` 或 `fill: ""` 均视为「无底色」。

#### 8.2 单元格文字颜色（`leaf.color` 与 `t: 0` / `t: 5`）

- **压缩后叶子属性形态。** 文字颜色压缩在 `span[data-type="leaf"]` 的 `color` 属性上，取值为**纯字符串 `"#RRGGBB"`**（例如 `["span", { "bold": true, "color": "#646568", "data-type": "leaf" }, "加粗"]`），不是 `{ "value": "#..." }` 对象。
- **原地设置与覆盖文字颜色（`t: 0` 添加标记）。** 路径 `p` 指向 `span[data-type="text"]`（`[tableBlockIndex, trIndex, tcIndex, pIndex, spanIndex]`，若位于 `inlineCode` 或 `a` 内则继续下钻到其子 `span[data-type="text"]`），`o` 为字符偏移、`l` 为字符长度，`m` 为 `{"t":"color","d":{"value":"#RRGGBB"}}`：

```json
{
  "t": 0,
  "p": [42, 0, 1, 0, 0],
  "o": 0,
  "l": 6,
  "m": { "t": "color", "d": { "value": "#1564DC" } },
  "v": 1,
  "rt": "body"
}
```

  - 单条 `t: 0` 即可直接设置或覆盖已有文字颜色（实测 `#1564DC` → `#123456` 单步压缩生效），且原位保留同一文本 span 内各叶子的 `bold`、`italic`、`strike`、`underline` 与锚点属性，无需删插文本。
- **原地清除文字颜色（`t: 5` 移除标记）。** 使用 `t: 5` 并**必须传入与目标叶子当前颜色完全一致的 `m.d.value`**（若单格内含混合文字色，需按各带色叶子分段分别发出对应 `o`、`l` 与当前色值的 `t: 5`）：

```json
{
  "t": 5,
  "p": [42, 0, 1, 0, 0],
  "o": 0,
  "l": 6,
  "m": { "t": "color", "d": { "value": "#123456" } },
  "v": 1,
  "rt": "body"
}
```

  - 单独发送精确匹配的 `t: 5` 即可在压缩后**彻底移除** `leaf[1].color` 键，并完整保留 `bold`/`italic`/`strike` 等其他样式。
  - **钉钉网页端清色残留兼容。** 钉钉网页编辑器点击「默认」时先发 `t: 5` 再发一条 `t: 0`（`m.d.value: ""`），压缩后会在叶子上留下 `"color": ""`。读侧解析与简单表格白名单校验必须将 `color: ""` 视为「无自定义文字颜色」。

#### 8.3 钉钉原生色板与 `#RRGGBB` 兼容性

从钉钉网页编辑器 `bi-toolbar-table-fill`（表格底色）与 `bi-toolbar-color`（文字颜色，默认色 `#2C2C2B`）采集到内置两套完整色卡：**「标准色卡」**（7×10，共 70 色）与**「艺术色卡」**（6×10 有效色块，共 60 色），完整色卡矩阵见 [adoc-table-style-compaction.json](../tests/fixtures/adoc-table-style-compaction.json) 的 `nativePalettes` 字段。

七组语义色的权威原生映射（全部取自上述钉钉原生色卡，确保同类语义色底字搭配具备良好可读对比度）：

| 语义色名 | 底色浅色值（`fill`） | 原生色卡来源 | 文字可读前景色（`color`） | 原生色卡来源 | 对比度（字/底 · 字/白） |
| --- | --- | --- | --- | --- | --- |
| `gray` | `#F5F6F7` | 艺术色卡 R2C2 | `#646568` | 艺术色卡 R4C1 | 5.39:1 · 5.83:1 |
| `blue` | `#E8F2FE` | 艺术色卡 R2C7 | `#1564DC` | 艺术色卡 R6C7 | 4.77:1 · 5.40:1 |
| `green` | `#ECF9F0` | 艺术色卡 R2C6 | `#0F7B6C` | 艺术色卡 R1C6 | 4.76:1 · 5.16:1 |
| `yellow` | `#FFF3CE` | 标准色卡 R3C8 | `#7F6100` | 标准色卡 R7C8 | 5.25:1 · 5.81:1 |
| `orange` | `#FEF6E9` | 艺术色卡 R2C4 | `#C65A14` | 标准色卡 R6C6 | 4.02:1 · 4.31:1 |
| `red` | `#FEF3F3` | 艺术色卡 R2C10 | `#BB2626` | 艺术色卡 R6C10 | 5.65:1 · 6.14:1 |
| `purple` | `#F0EBF7` | 艺术色卡 R2C8 | `#6940A5` | 艺术色卡 R1C8 | 6.23:1 · 7.30:1 |

- **任意 `#RRGGBB` 十六进制色值兼容性结论：服务端压缩与网页渲染均完整支持，无固定色板白名单限制。** 实测非色卡色值 `#E6F7FF`（单元格底色）与 `#123456`（文字颜色）均通过服务端快照压缩（`baseVersion === revision`、`appliedDeltaCount === 0`），且在新开无缓存 Chrome 硬刷新后的阅读态与编辑态中分别精确渲染为 `rgb(230, 247, 255)` 与 `rgb(18, 52, 86)`（与钉钉界面提供「其他颜色」自定义取色器一致）。

#### 8.4 复杂表格保真、链接文字色表现与实测记录

在含 `colSpan: 2, rowSpan: 2` / `vMerge: "continue"` 合并单元格、双段落、`bold`/`italic`/`strike`、`inlineCode`、数学公式（`application/x-alidocs-plugin-formula`）、行内链接（`a[href]`）、空单元格及未触及既有底色单元格（`#FFF3CE`）的复杂表格样例上执行单次原子提交与清色回读：

| 实测项 | 写前修订版本 | 服务端确认 | 首次回读 `baseVersion / appliedDeltaCount` | 压缩回读 `baseVersion / appliedDeltaCount` | 结果 |
| --- | ---: | ---: | --- | --- | --- |
| 原生色板设置底色（`t: 9` `pr.data.fill`） | 208 | 209 | 207 / 2 | 209 / 0 | `tc.fill = "#E8F2FE"` |
| 任意十六进制设置底色（`#E6F7FF`） | 211 | 212 | 210 / 2 | 212 / 0 | `tc.fill = "#E6F7FF"` |
| 省略键清除底色（`pr.data` 去除 `fill`） | 212 | 213 | 212 / 1 | 213 / 0 | `tc.fill` 键彻底移除 |
| 原生色板设置文字颜色（`t: 0`） | 214 | 215 | 213 / 2 | 215 / 0 | `leaf.color = "#1564DC"` |
| 任意十六进制覆盖文字颜色（单步 `t: 0`） | 215 | 216 | 215 / 1 | 216 / 0 | `leaf.color = "#123456"` |
| 精确值清除文字颜色（单步 `t: 5`） | 217 | 218 | 217 / 1 | 218 / 0 | `leaf.color` 键彻底移除 |
| 复杂表格单次原子批量着色 | 219 | 220 | 219 / 1 | 220 / 0 | 整表与其余 42 块 / 14 非主部件全保真 |
| 合并单元格多段多样式原子清色 | 220 | 221 | 220 / 1 | 221 / 0 | `fill`/`color` 清空，富文本与公式全保留 |

- **网页硬刷新（阅读态 & 编辑态）核验**：
  - 合并单元格 `(1,1)` 精确渲染 `rgb(245, 246, 247)` 底色与 `rgb(100, 101, 104)` 文字色；加粗（`font-weight: 700`）、斜体（`italic`）、删除线（`line-through`）、公式（`E=mc^2`）与未触及单元格 `(3,3)` 的 `#FFF3CE` 底色均完整保留；空单元格 `(2,3)` 正常渲染 `#FEF3F3` 底色。
  - **链接内文字设色的钉钉原生表现**：对 `a > span[data-type="text"]` 执行 `t: 0` 设色（实测 `(3,1)` 设为 `#BB2626`、`(1,1)` 设为 `#646568`）后，压缩快照完整保留 `a.href` 并在链接内叶子写入 `color`；钉钉网页端在**阅读态与编辑态均会将该颜色同时应用到 `<a>` 元素及其内部 `<span>` 上**（覆盖默认链接蓝，实测渲染为 `rgb(187, 38, 38)` 与 `rgb(100, 101, 104)`），点击链接语义不受破坏。
  - **`inlineCode` 内文字设色表现**：对 `inlineCode > span[data-type="text"]` 执行 `t: 0` 设色后，压缩快照保留 `inlineCode` 结构，网页端保留 `<code>` 容器并在其内部 `<span>` 渲染目标文字颜色。

#### 8.5 已实测的无效形态与实现注意事项

以下操作均收到 WebSocket `ack`，但经服务端快照压缩（`appliedDeltaCount === 0`）后**静默失效（目标节点原样不变）**，均已收录于脱敏样本的 `compactedNoOps`：
1. 对 `tc` 发出不带 `pr.data` 包装的扁平 `t: 9`（`pr: { fill: "#ECF9F0" }, ppr: {}`，修订版本 209→210）。
2. 直接对 `span[data-type="leaf"]` 节点路径发出 `t: 9`（修订版本 207→208，随 209 压缩确认叶子未变）。
3. 对 `span[data-type="text"]` 发出 `m.d: {}`（未提供当前色值）的 `t: 5` 清除颜色（修订版本 216→217）。

> 工程实现说明：本地增量折叠器 `src/doc/delta-folder.ts` 已实现 `t: 9` 的 `pr.data` 展平与 `t: 0` / `t: 5` 标记增删折叠，并通过 `tests/doc-table-style-schema-and-compaction.test.ts` 与 `tests/doc-update-table-style.test.ts` 基于 #50 实测压缩样本验证与上述真实服务端压缩结果一致。

### 9. 表格单元格合并与拆分（#57）

本节记录真实钉钉沙盒文档经网页编辑器原生操作录制、纯协议 WebSocket 协同增量验证、服务端快照压缩（`baseVersion === revision`、`appliedDeltaCount === 0`）与网页阅读态/编辑态禁用缓存硬刷新双验收后的表格合并与拆分协议规范，完整脱敏样本见 [adoc-table-merge-compaction.json](../tests/fixtures/adoc-table-merge-compaction.json)。

#### 9.1 两种并存的合并表格结构模型

1. **现代钉钉网页编辑器原生模型（`hidden: true` 全矩阵占位，#57 实测权威写侧结构）**
   - 表格中每一行 `tr` 始终保留完整 `columnCount` 个物理 `tc` 节点，合并与拆分全程不删除也不增插 `tc`。
   - 合并区域左上角起点格携带 `{ uuid, ..., rowSpan: R, colSpan: C }`（省略 `hidden` 或 `hidden: false`）。
   - 合并区域内所有被覆盖的非左上角单元格原位保留在各自 `tr[r]` 的 `tc[c]` 槽位，携带 `{ uuid, ..., rowSpan: 1, colSpan: 1, hidden: true }` 及一个空占位段落 `p`。
   - 不写入 `vMerge`，也不会产生尾部零宽空占位 `tc`。
2. **历史 / OOXML 导入模型（`vMerge: "continue"` + 可选尾部零宽空 `tc`，见 §7 与 §8）**
   - 同行横向被覆盖格省略，跨行纵向延续格携带 `{ uuid, colSpan: <起点列跨度>, rowSpan: 1, vMerge: "continue" }`，行尾可能保留多余的 `1×1` 零宽空占位 `tc`。
   - 同一张表格内严禁混用 `hidden: true` 与 `vMerge: "continue"`；且超出 `colsWidth.length` 的尾部溢出单元格仅在历史压缩表格且满足 `1×1` 空段落时合法。

#### 9.2 原地合并（`merge`）WebSocket 增量序列

- **起点格与被覆盖格属性更新（`t: 9`）**：使用与 §8.1 相同的 `pr.data` / `ppr.data` + `ppr.type: "table-cell"` 包装，将起点格更新为目标 `rowSpan` / `colSpan`，将被覆盖格更新为 `rowSpan: 1, colSpan: 1, hidden: true`。
- **原生非空单元格内容拼接（`t: 4` 移动节点 + `t: 1` 补空段落）**：钉钉网页编辑器按行优先顺序发出 `t: 4`（`p` 为源块路径、`np` 为目标路径）将非空被合入格的内部块无损移入左上角单元格末尾，随后用 `t: 1` 在原被合入格补回一个空段落 `p`；若被合入格原本为空，则仅发 `t: 9` 标记 `hidden: true`：

```json
[
  {
    "t": 9,
    "p": [42, 0, 0],
    "pr": { "data": { "uuid": "<originTcUuid>", "fill": "#E8F2FE", "rowSpan": 1, "colSpan": 2 } },
    "ppr": { "data": { "uuid": "<originTcUuid>", "fill": "#E8F2FE" }, "type": "table-cell" },
    "v": 1,
    "rt": "body"
  },
  {
    "t": 9,
    "p": [42, 0, 1],
    "pr": { "data": { "uuid": "<coveredTcUuid>", "fill": "#FFF3CE", "rowSpan": 1, "colSpan": 1, "hidden": true } },
    "ppr": { "data": { "uuid": "<coveredTcUuid>", "fill": "#FFF3CE" }, "type": "table-cell" },
    "v": 1,
    "rt": "body"
  },
  {
    "t": 4,
    "p": [42, 0, 1, 0],
    "np": [42, 0, 0, 1],
    "v": 1,
    "rt": "body"
  },
  {
    "t": 1,
    "p": [42, 0, 1, 0],
    "n": ["p", { "uuid": "<emptyPUuid>" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]],
    "v": 1,
    "rt": "body"
  }
]
```

- **纯协议 `keep-top-left` 丢弃内容（`t: 6` + `t: 1`）**：对非空被合入格不发 `t: 4`，改发 `t: 6` 删除原内部块并用 `t: 1` 补回空段落 `p`（实测修订版本 242→243 压缩存活且阅读态/编辑态硬刷新渲染一致）。
- **二次包含合并**：当选区完整包含既有合并单元格（如已纵向合并 `(2,1)–(3,1)` 后再扩展合并为 `(2,1)–(3,2)`）时，更新起点格跨度为 `rowSpan: 2, colSpan: 2`，仅对新增被覆盖格标记 `hidden: true` 并处理其内容；原已隐藏格保持不变。

#### 9.3 原地拆分（`split`）、带底色格底色表现与简单表格回归

- **钉钉原生拆分与带底色格继承规则（已实测锁定）**：
  - 钉钉原生「拆分单元格」对合并区域内每个物理 `tc` 发出 `t: 9`，仅更新 `rowSpan: 1, colSpan: 1, hidden: false`，**不改写任何物理 `tc` 既有的 `fill` 属性**；原合并格内全部段落保留在左上角格，新拆出格显示空段落。
  - 在钉钉网页编辑器中给**已合并单元格**着色（实测 `#F9DDB2`）时，编辑器会向该合并区域的**全部物理 `tc`（含全部 `hidden: true` 被覆盖格）**同时写入该 `fill`。因此拆分「合并后着色的单元格」时，新拆出的所有单元格均继承该底色（网页渲染为 `rgb(249, 221, 178)`）。
  - 若底色是在合并**之前**分别设置在各格上的（如 `(1,1)` `#E8F2FE` 与 `(1,2)` `#FFF3CE`，或 `(2,1)` `#ECF9F0` 与其余无底色格），原生合并不会改写被隐藏格的 `fill`，拆分后各物理格分别显露各自原有底色（原无底色格保持无底色，原有底色格恢复其原底色）。
- **纯协议省略 `hidden` 键恢复普通简单表格**：钉钉原生拆分会在 `tc[1]` 上残留 `"hidden": false`；实测表明，纯协议拆分时在 `pr.data` 中**省略 `hidden` 键**（同时在 `ppr.data` 保留 `"hidden": true`），服务端压缩后会彻底删除 `hidden` 属性，使全表拆回 `1×1` 且无自定义着色、单段落的表格自动回归普通简单表格（`opaque: false`），且阅读态与编辑态硬刷新渲染均正常：

```json
{
  "t": 9,
  "p": [43, 0, 1],
  "pr": { "data": { "uuid": "<coveredTcUuid>", "rowSpan": 1, "colSpan": 1 } },
  "ppr": { "data": { "uuid": "<coveredTcUuid>", "rowSpan": 1, "colSpan": 1, "hidden": true }, "type": "table-cell" },
  "v": 1,
  "rt": "body"
}
```

#### 9.4 历史 `vMerge: "continue"` 兼容契约与验证边界

- **现代原生基线与历史兼容的分界**：现代钉钉网页编辑器新建与编辑的合并表格统一采用 §9.1–9.3 已实测验证的 `hidden: true` 全矩阵占位模型；但历史文档或 OOXML 导入表格仍可能以 `vMerge: "continue"` 纵向延续格 + 同行被覆盖格省略 + 行尾多余 `1×1` 零宽空占位 `tc` 形态存储（历史读侧与着色样本见 §7、§8 及 `tests/fixtures/adoc-table-style-compaction.json`）。
- **单表模型严格隔离（严禁混用）**：`table-merge` 在检测到既有表格属于历史 `vMerge` 模型时，始终沿用同一套历史结构执行原地变更，**绝不在同一张表格内混用 `hidden: true` 与 `vMerge: "continue"`**：
  - **原地合并（`merge`）**：按行优先处理被合入格内容策略（`concat` 用 `t: 4` 移入起点格并剔除原空占位段、`keep-top-left` 丢弃被覆盖格内容），更新起点格 `rowSpan` / `colSpan`，删除同行横向被覆盖的 `tc`，并在跨行续行将左上角列槽位更新/补齐为 `{ colSpan: <起点列跨度>, rowSpan: 1, vMerge: "continue" }`。
  - **原地拆分（`split`）与简单表格回归**：将起点格恢复为 `rowSpan: 1, colSpan: 1`，移除续行对应槽位的 `vMerge: "continue"` 并补齐横向缺失的 `1×1` 空单元格 `tc`；当全表所有合并单元格均拆回 `1×1` 时，自动清理残留的尾部零宽空占位 `tc`，使无自定义着色且单段落的历史表格满足 #56/#59 简单表格自动回归契约（可无损往返为标准 GFM 表格）。
- **真机与离线验证边界说明**：
  - §9.1–9.3 及下方 §9.5 中的真实钉钉沙盒快照压缩（`baseVersion === revision`、`appliedDeltaCount === 0`）与网页阅读态/编辑态禁用缓存硬刷新双验收，全部覆盖现代钉钉网页编辑器权威写侧模型（`hidden: true` 全矩阵）。
  - 因现代钉钉网页编辑器已不再新生成 `vMerge: "continue"` 合并表格，历史模型的读侧/着色压缩样本来自 §7–§8 既有真实沙盒文档，而历史模型的 `table-merge` 写侧合并、拆分、批内编排与尾部零宽空占位清理则通过 `FakeAlidocsServer`、`foldDocumentDeltas` 与 `validateAdocBlocksSchema` 执行确定性离线回归验收（见 `tests/doc-update-table-merge.test.ts` 与 `tests/doc-table-merge-schema-and-compaction.test.ts`）。

#### 9.5 沙盒压缩与双态渲染实测记录

| 实测项 | 写前修订版本 | 服务端确认 | 压缩回读 `baseVersion / appliedDeltaCount` | 双态硬刷新与保真结论 |
| --- | ---: | ---: | --- | --- |
| 原生横向合并（非空拼接 + 异色底色） | 231 | 232 | 随 235 压缩 `235 / 0` | `(1,1)` 1×2 底色 `#E8F2FE`，含两段；`(1,2)` `hidden: true` |
| 原生纵向合并（顶格着色 + 底格为空） | 232 | 233 | 随 235 压缩 `235 / 0` | `(2,1)` 2×1 底色 `#ECF9F0`；`(3,1)` `hidden: true` |
| 原生矩形 2×2 合并（4 格非空 + 异色底色） | 233 | 234 | 随 235 压缩 `235 / 0` | `(2,3)` 2×2 底色 `#F0EBF7`，`t: 4` 按行优先拼入 4 段 |
| 原生二次包含合并（吸收既有纵向合并格） | 234 | 235 | `235 / 0` | `(2,1)` 扩为 2×2，其余 42 块与 `(4,4)` 未触及底色全保真；阅读/编辑双态渲染一致 |
| 原生拆分带底色横向与矩形合并格至全 `1×1` | 235 | 236–238 | `238 / 0` | 各格恢复自身物理 `fill`（原无底色保持无色，原异色恢复原色）；阅读/编辑双态一致 |
| 原生给已合并 2×2 格着色后拆分 | 238 | 239–242 | `242 / 0` | 着色时写入 4 个物理 `tc`，拆分后 4 格全部保留 `#F9DDB2`（`rgb(249, 221, 178)`） |
| 纯协议 `keep-top-left` 2×2 合并（`t: 9 + t: 6 + t: 1`） | 242 | 243 | `243 / 0` | 2×2 合并存活，仅保留左上角内容，阅读/编辑硬刷新渲染一致 |
| 纯协议省略 `hidden` 拆回全 `1×1` | 243 | 244 | `244 / 0` | `hidden` 键彻底移除，自动恢复 `opaque: false` 简单表格，阅读/编辑硬刷新渲染一致 |

> 工程实现说明：本地增量折叠器 `src/doc/delta-folder.ts` 已新增 `t: 4`（节点移动 `p -> np`）支持，离线校验器 `tests/helpers/adoc-jsonml-validator.ts` 已覆盖现代 `hidden: true` 全矩阵模型与历史 `vMerge: "continue"` + 尾部零宽空占位 `tc` 模型的合法与非法结构校验，并通过 `tests/doc-table-merge-schema-and-compaction.test.ts` 验证全量压缩样本折叠逐字段一致。

## 配套确定性校验与沙盒回归

- 离线确定性校验：`tests/helpers/adoc-jsonml-validator.ts`（`validateAdocBlocksSchema`）与 `tests/helpers/fake-alidocs-server.ts` 压缩过滤。
- 真实服务端写入压缩回归：`npm run smoke:live:write -- --allow-write [--suite core|inline|table-style|table-merge|all]`（从本机 `.env.local` 读取 `DTDOC_SMOKE_DOC`）。
- 真实 Web 渲染双态探针（严格只读、禁用缓存硬刷新、自动脱敏）：`node scripts/probe-web-render.mjs [--block-id <id>] [--edit]`。

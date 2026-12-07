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

## 配套确定性校验与沙盒回归

- 离线确定性校验：`tests/helpers/adoc-jsonml-validator.ts`（`validateAdocBlocksSchema`）与 `tests/helpers/fake-alidocs-server.ts` 压缩过滤。
- 真实服务端写入压缩回归：`npm run smoke:live:write -- --allow-write`（从本机 `.env.local` 读取 `DTDOC_SMOKE_DOC`）。

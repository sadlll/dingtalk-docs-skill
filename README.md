# dingtalk-docs-skill（`dtdoc`）

面向 AI Agent 与开发者的钉钉网页版**文字文档（`adoc`）**读写与安全更新 CLI 工具及 Agent Skill。

在企业未开放钉钉开放平台应用授权（无法使用官方 `dws` CLI 与服务端 OpenAPI）的场景下，本项目通过用户本机钉钉网页版扫码产生的**网页会话（Web Session）**，以**纯 HTTP 读取 + Node.js 原生 WebSocket 增量写入**完成单篇文字文档的亚秒级原地更新，并内置乐观锁、保留块防误覆盖与写后回读校验等安全护栏。

> 领域术语定义见 [`GLOSSARY.md`](GLOSSARY.md)。核心架构决策见 [`ADR-0001`](docs/adr/0001-web-session-http-first-with-playwright-fallback.md)（纯 HTTP/WS 协议与 Playwright 职责边界）、[`ADR-0002`](docs/adr/0002-single-document-node-scope-first.md)（首期单文档节点边界）、[`ADR-0003`](docs/adr/0003-lossless-rich-blocks-and-text-diagram-first.md)（富文本块白名单）、[`ADR-0004`](docs/adr/0004-atomic-block-crud-and-opaque-observability.md)（块级更新与保留块保护）、[`ADR-0005`](docs/adr/0005-structured-writable-opaque-blocks-and-pure-protocol-boundary.md)（受控写入视觉/媒体块与纯协议底线）、[`ADR-0006`](docs/adr/0006-document-node-rename-command-and-metadata-boundary.md)（独立纯 HTTP `doc rename` 文档标题修改与元数据边界）、[`ADR-0007`](docs/adr/0007-inline-update-and-rich-table-fidelity.md)（段内更新与复杂表格保真）、[`ADR-0008`](docs/adr/0008-in-place-table-styling.md)（原地表格着色与表格读侧可观测性）与 [`ADR-0009`](docs/adr/0009-in-place-table-merge-and-split.md)（原地表格单元格合并与拆分）。

---

## 核心特性与产品边界

- **零企业开放平台授权**：复用用户本机网页会话访问当前账号有权限的**文档节点（Document Node）**，同时兼容知识库内文档与个人文档空间文档。
- **日常读写零浏览器依赖**：
  - `dtdoc doc read`：100% 纯 HTTP 读取（`GET /i/nodes/<nodeId>` → `POST /api/document/data` → `GET /api/collab/v2/getDeltasWithVersion`），自动按版本升序折叠主文档 `body` 及同文档包插件 `part` 的未合并增量（`init_we_plugin` / `set_data`），计算权威**修订版本（Revision）**。
  - `dtdoc doc rename`：100% 纯 HTTP 修改单篇 `adoc` 的**文档标题（Document Title）**（`PUT /core/api/document/rename`，详见 [`ADR-0006`](docs/adr/0006-document-node-rename-command-and-metadata-boundary.md) 与 [协议契约](docs/doc-rename-http-protocol.md)），兼容知识库与个人文档空间，提供 `--expected-title` 标题级乐观锁、同名零写幂等与写后纯 HTTP 回读核验，与正文 WebSocket 及修订版本解耦。
  - `dtdoc doc update` 支持末尾追加（`append`）、定点插入（`insert`）、单块或区间替换（`replace`）、块级删除（`delete`）、整篇覆写（`overwrite`）、段内更新（`inline`）、原地表格着色（`table-style`）与原地表格合并（`table-merge`）。实际更新通过 Node.js 原生 WebSocket 提交一个增量批次，包含主文档操作及关联插件 `init_we_plugin`，随后通过 HTTP 回读校验。
  - `playwright-core` 仅在 `dtdoc auth login` 时复用本机 Google Chrome 完成一次性扫码登录，不下载额外浏览器二进制。
- **四类富文本块双向无损读写（`ADR-0003`）**：除标准标题、段落、列表、引用与代码块外，支持**简单表格**（GFM 表格）、**文本绘图**（`` ```mermaid ``）、**简单高亮块**（Markdown Alert）与**数学公式**（`$...$` / `$$...$$`）与钉钉原生块的双向无损往返；同时严格通过白名单将复杂表格、画布型流程图（`/lct`）、嵌套保留元素的高亮块等归入**保留块（Opaque Block）**加以保护。
- **视觉与媒体块受控写入（`ADR-0005`）**：`dtdoc doc update` 支持本地 PNG 内联图片（`/tp`）、声明式内嵌白板（`/bb`）、内嵌脑图（`/nt`）、原生画布流程图（`/lct`）与内嵌路线图（`/lxt`）。写入后继续按**保留块（Opaque Block）**保护。
- **明确的产品边界（`ADR-0002` / `ADR-0006`）**：
  - 仅支持通过已知 URL（`https://alidocs.dingtalk.com/i/nodes/<nodeId>`）或 `nodeId` 操作单篇**已有**文字文档（`adoc`），包括正文读取（`doc read`）、修改**文档标题（Document Title）**（`doc rename`）与块级正文更新（`doc update`）。
  - 不支持单条命令同时修改标题与正文、自动同步正文 `# H1` 标题块、知识库空间枚举、目录树浏览/新建/复制/移动/删除、协作者权限与分享管理，也不包含电子表格（`axls`）、多维表（`able`）、脑图（`amind`）、白板（`adraw`）等非 `adoc` 内容类型（已通过**内容适配器（Content Adapter）**预留后续扩展边界）。

---

## 环境要求

- **Node.js**：`>= 22.0.0`（依赖原生 `fetch`、`WebSocket` 与 `crypto.randomUUID`）
- **Google Chrome**（仅 `dtdoc auth login` 扫码登录需要）：通过 `playwright-core` 的 `channel: "chrome"` 复用本机已安装的 Chrome；日常读写与环境变量 Cookie 模式无需浏览器

---

## 安装与构建

```bash
git clone https://github.com/sadlll/dingtalk-docs-skill.git
cd dingtalk-docs-skill

npm ci
npm run build
```

如需在任意目录直接执行 `dtdoc` 命令（推荐，挂载为 AI Agent Skill 时要求 `dtdoc` 在 `PATH` 中可用）：

```bash
npm link
dtdoc auth status
```

也可不执行全局链接，直接通过构建产物运行：

```bash
node dist/bin/dtdoc.js auth status
```

---

## 认证与网页会话管理

### 1. 本机扫码登录（推荐）

```bash
# 拉起本机 Chrome 打开 alidocs.dingtalk.com，扫码完成后自动采集并持久化会话
dtdoc auth login

# 自定义扫码等待超时（默认 300000 毫秒 / 5 分钟）
dtdoc auth login --timeout 180000
```

登录成功后，网页会话自动保存至 `~/.config/dingtalk-docs-skill/session.json`，文件权限强制设为 `0600`（仅当前系统用户可读写），绝不会写入代码仓库。

### 2. 检查与清除会话

```bash
# 纯 HTTP 探活，检查当前网页会话是否仍有效（stdout 返回结构化 JSON）
dtdoc auth status

# 删除本地会话文件
dtdoc auth logout
```

### 3. 环境变量 Cookie 兜底（无图形界面场景）

在无图形界面或已有 Cookie 的环境中，可直接通过 `DINGTALK_COOKIE` 环境变量注入网页会话（需包含 `doc_atoken` 及 `XSRF-TOKEN`）：

```bash
export DINGTALK_COOKIE="doc_atoken=...; XSRF-TOKEN=..."
dtdoc auth status
```

### 常用运行时环境变量

| 环境变量 | 说明 | 默认值 |
|---|---|---|
| `DINGTALK_COOKIE` | 手动注入完整 Cookie 头作为会话兜底（当本地会话文件不存在时生效） | 未设置 |
| `DTDOC_SESSION_PATH` | 覆盖本地网页会话文件路径 | `~/.config/dingtalk-docs-skill/session.json` |
| `DTDOC_CHROME_PROFILE_DIR` | 覆盖扫码登录时 Chrome 持久化配置目录 | `~/.config/dingtalk-docs-skill/chrome-profile` |
| `DTDOC_LOGIN_TIMEOUT_MS` | 覆盖 `auth login` 默认超时（毫秒） | `300000` |
| `DTDOC_WS_TIMEOUT_MS` | 覆盖协同 WebSocket 操作超时（毫秒） | `15000` |
| `DTDOC_SMOKE_DOC` | 手工线上冒烟脚本的默认测试文档 URL 或 `nodeId` | 未设置 |

---

## `dtdoc` CLI 使用示例

所有 `dtdoc` 命令的 `stdout` 均输出单行结构化 JSON（包含 `ok`、`command`、`nodeId`、`transport`、`data` 或 `errorCode`/`message`/`details`），`stderr` 仅输出脱敏日志。

### 读取文字文档（`doc read`）

```bash
# 读取 Markdown 正文（支持完整 URL 或纯 nodeId）
dtdoc doc read "https://alidocs.dingtalk.com/i/nodes/<nodeId>"

# 写前必用：附带块标识（blockId）与保留块占位符，同时返回权威 revision
dtdoc doc read "<nodeId>" --with-ids

# 输出完整结构化 JSON 块模型（保留块可含 opaqueSubtype、opaqueSummary，表格块附带 table 结构化元数据）
dtdoc doc read "<nodeId>" --format json

# 省体积 JSON 视图：省略每块原始 raw JSONML，保留表格 table 元数据（坐标、跨度与当前底色/文字色）
dtdoc doc read "<nodeId>" --format json --omit-raw

# 省 Token 紧凑摘要模式：不返回 markdown 与 raw，仅输出 revision、统计与每块短摘要
dtdoc doc read "<nodeId>" --summary

# 查看结构化 JSON 帮助或离线校验/预览白板 SVG
dtdoc --help
dtdoc whiteboard preview --content-file ./board.md --svg-out ./board-preview.svg
```

有子类型或摘要的保留块会在 Markdown 占位符中显示相应元信息。读不到这两项时沿用原占位符。`--with-ids` 还会显式标出可用于批量清理的空段落。以下是返回的 `data.markdown` 摘录。

```markdown
<!-- block:canvas-flowchart type:card subtype:flowchart summary:"历史审批流程" -->

<!-- block:blank-1 type:paragraph empty:true -->

<!-- block:unknown type:futureWidget -->
```

在 `--with-ids` 或 `--format json` 的 `data.blocks[]` 中，同一张卡片可包含以下字段。

```json
{
  "blockId": "canvas-flowchart",
  "type": "card",
  "opaque": true,
  "opaqueReason": "opaque_block_tag:card",
  "opaqueSubtype": "flowchart",
  "opaqueSummary": "历史审批流程"
}
```

摘要优先从 Hetu 插件卡片、复杂表格、媒体与链接卡片、含评论或脚注锚点的块提取。摘要折叠空白并截断到约 100 字符，链接预览省略查询串，Markdown 占位符会转义双引号和可破坏 HTML 注释的字符。

### 修改文档标题（`doc rename`，`ADR-0006`）

修改单篇已有 `adoc` 的**文档标题（Document Title）**走独立纯 HTTP 子命令（[`ADR-0006`](docs/adr/0006-document-node-rename-command-and-metadata-boundary.md)），不建立 WebSocket 连接，也不改动正文块与正文修订版本（`Revision`）：

```bash
# 命令形态
dtdoc doc rename <url|nodeId> --title <newTitle> [--expected-title <oldTitle>] [--dry-run] [--yes]
```

**参数说明**：

- `--title <newTitle>` / `--title=<newTitle>`（必填）：目标文档标题（仅接受具名参数，不接受第二位置参数）。CLI 自动 `trim()` 首尾空白，并在发网前拒绝空串、换行/控制字符及超过 255 字符的值（`INVALID_ARGUMENT`）；**标题以 `-` 开头时使用 `--title=<value>` 写法**，避免被解析为 flag。
- `--expected-title <oldTitle>` / `--expected-title=<oldTitle>`（可选）：标题级精确匹配 CAS 乐观锁；若服务端当前标题不匹配，直接返回 `REVISION_CONFLICT`（退出码 `4`，`details` 附 `expectedTitle` / `currentTitle`）。无条件覆盖时省略该参数。
- `--dry-run`（可选）：纯 HTTP 预检，零远端写请求，返回 `dryRun: true`、`applied: false`、`unchanged`、`oldTitle` 与 `newTitle`。
- `--yes`（可选）：写操作确认门禁，实际改名缺失时返回 `CONFIRMATION_REQUIRED`（退出码 `4`）；若当前标题与目标标题一致，命令执行零写请求幂等 No-op，直接返回 `applied: false`、`unchanged: true`（无需 `--yes`）。

**典型示例**：

```bash
# 1. 预览改名计划（纯 HTTP，零写入）
dtdoc doc rename "https://alidocs.dingtalk.com/i/nodes/<nodeId>" \
  --title "项目架构设计（终稿）" \
  --expected-title "项目架构设计（草稿）" \
  --dry-run

# 2. 确认后提交改名，自动纯 HTTP 回读核验
dtdoc doc rename "<nodeId>" \
  --title "项目架构设计（终稿）" \
  --expected-title "项目架构设计（草稿）" \
  --yes

# 3. 标题以 "-" 开头时，使用 --title=<value> 形式
dtdoc doc rename "<nodeId>" --title="- 2026 Q4 复盘纪要" --yes

# 4. 同名幂等重试（当前标题已是目标值时零写请求，直接返回 unchanged: true，免 --yes）
dtdoc doc rename "<nodeId>" --title "项目架构设计（终稿）"
```

**JSON 返回契约示例（正式提交成功）**：

```json
{
  "ok": true,
  "command": "doc.rename",
  "nodeId": "<nodeId>",
  "transport": "http",
  "data": {
    "dryRun": false,
    "applied": true,
    "unchanged": false,
    "oldTitle": "项目架构设计（草稿）",
    "newTitle": "项目架构设计（终稿）",
    "expectedTitle": "项目架构设计（草稿）",
    "verified": true,
    "verification": {
      "readBackTitle": "项目架构设计（终稿）",
      "readBackTransport": "http"
    }
  }
}
```

> 写后纯 HTTP 回读若发现服务端标题与预期不一致，将返回 `WRITE_VERIFICATION_FAILED`（退出码 `6`）；`doc rename` 仅修改文档节点元数据标题，不会自动修改正文 `# H1` 标题块。

### 更新模式（`doc update`）

| 模式 | 定位参数 | 内容 | 保留块规则 |
|---|---|---|---|
| `append` | 省略定位 | 必填 | 在末尾新增内容 |
| `insert` | 单个 `--block-id` 或唯一 `--match`，加必填 `--position before\|after` | 必填 | 可用 ID 锚定保留块，无需 `--force` |
| `replace` | 单个 `--block-id`、唯一 `--match` 或 `--start-block-id` 与 `--end-block-id` | 必填 | 移除保留块须传 `--force` |
| `delete` | 一个或多个 `--block-id`、唯一 `--match` 或 `--start-block-id` 与 `--end-block-id` | 拒绝内容参数，跳过标准输入 | 删除保留块须传 `--force`，且必须保留至少一个顶层块 |
| `overwrite` | 省略定位 | 必填 | 文档含保留块时须传 `--force` |
| `inline` | 单个 `--block-id`；替换时传 `--match`，表格单元格另传 `--row` 与 `--column` | 非空单行纯文本 | 保留原块及改动范围外的内容，阻断触及链接、批注和脚注锚点的改动 |
| `table-style` | 单个既有表格 `--block-id`（排除 `sr: true` 分栏布局） | 声明式 JSON 规则（`{"rules":[...]}`） | 原地设置或清除单元格底色（`background`）与文字颜色（`textColor`），保留表格结构与富文本，操作复杂表格无需 `--force` |
| `table-merge` | 单个既有表格 `--block-id`（排除 `sr: true` 分栏布局） | 声明式 JSON 规则（`{"rules":[...]}`） | 原地合并（`merge`）与拆分（`split`）单元格；无损合并/拆分及纯文本 `keep-top-left` 无需 `--force`，仅 `keep-top-left` 丢弃含保留元素单元格时须传 `--force` |

- 各模式共用 `--revision <rev>`、`--dry-run` 和 `--yes`。`inline`、`table-style` 与 `table-merge` 正式提交须使用预检返回的修订版本并执行严格乐观锁校验（不可用 `--force` 跳过）。`--position` 仅供 `insert` 使用。
- 块级定位方式互斥。`--match` 在可编辑块的纯文本中做子串匹配，须唯一命中。区间包含两端，起点必须在终点之前或与终点相同。`insert` 和单块 `replace` 的 `--block-id` 只接受一个非空、不含逗号的 ID。`delete` 支持逗号分隔、重复传入 `--block-id` 或将两种写法合用。遇到空 ID、重复 ID 或缺失目标时整体拒绝。
- 通过 `--content <text>`、`--content-file <path>` 或标准输入三选一提供内容。块级写入使用 Markdown，段内更新使用非空单行纯文本，表格着色与表格合并使用声明式 JSON 规则。
- 用 `doc read --with-ids` 得到最新的 `revision` 和块 ID。使用相同的内容、定位参数与修订版本先带 `--dry-run` 预览，确认后改用 `--yes` 提交。以下示例中的修订版本和块 ID 均需换成实际读到的值。

### 段内更新（`--mode inline`）

```bash
# 在指定段落末尾追加文字
dtdoc doc update "<nodeId>" --mode inline --block-id "<blockId>" \
  --content " 补充说明。" --dry-run

# 预检唯一匹配的替换。正式提交使用预检返回的 baseRevision
dtdoc doc update "<nodeId>" --mode inline --block-id "<blockId>" \
  --match "12 月 12 日" --content "12 月 15 日" --dry-run

dtdoc doc update "<nodeId>" --mode inline --block-id "<blockId>" \
  --match "12 月 12 日" --content "12 月 15 日" --revision 12 --yes

# 预检表格单元格替换，按可见行列定位，合并单元格用左上角
dtdoc doc update "<nodeId>" --mode inline --block-id "<tableBlockId>" \
  --row 2 --column 3 --match "12 月 12 日" --content "12 月 15 日" --dry-run
```

追加采用段落默认样式，要求段尾存在原生文本 span。替换限于同一文本 span 中的统一样式，支持默认样式、加粗、斜体、删除线和单线下划线。命中零次、多处、跨不同样式或触及链接、批注、脚注锚点时，CLI 会指出原因并阻断提交。

表格单元格的 `--row` 和 `--column` 从 1 开始。原文须在指定单元格内唯一命中。段内替换保留表格标识、合并范围、底色、其他单元格和改动范围外的行内对象。表格整体的块级操作仍受保留块门禁约束。[表格定位示例](references/visual-blocks.md#三表格单元格内替换)

预检返回 `data.baseRevision` 及 `data.inlineChange`，包含块 ID、前后文字、目标块的预期 JSONML（`expectedRaw`）和完整正文与非主文档部件的预期指纹（`expectedContentFingerprint`）。表格单元格替换还返回命中的行列。`--force` 对段内更新的修订版本校验无效。提交后只有覆盖 `ackVersion` 的压缩快照核对通过才返回 `verificationStatus: "verified"`。如返回 `"pending"` 或提交结果不明确，用 `doc read --format json` 回读。核验方法见 [段内更新的回读核验](references/error-recovery.md#段内更新的回读核验)。

### 表格着色（`--mode table-style`，`ADR-0008`）

对既有普通简单表格与复杂保留块表格（排除 `sr: true` 分栏布局）原地设置或清除单元格底色（`background`）与文字颜色（`textColor`），支持单格（`cell`）、整行（`row`）、整列（`column`）与矩形区间（`range`），按声明顺序合并后一次原子提交：

```bash
# 1. 先用 --format json --omit-raw 读取表格 blockId、可见坐标、合并跨度与当前色值
dtdoc doc read "<nodeId>" --format json --omit-raw

# 2. 预检：第 1 行表头蓝底蓝字 + 第 2 行整行灰底灰字置灰 + 单格任意十六进制字色
dtdoc doc update "<nodeId>" --mode table-style --block-id "<tableBlockId>" \
  --content '{"rules":[{"row":1,"background":"blue","textColor":"blue"},{"row":2,"background":"gray","textColor":"gray"},{"cell":{"row":3,"column":2},"textColor":"#123456"}]}' \
  --dry-run

# 3. 使用预检返回的 baseRevision 提交（操作复杂保留块表格无需 --force）
dtdoc doc update "<nodeId>" --mode table-style --block-id "<tableBlockId>" \
  --content '{"rules":[{"row":1,"background":"blue","textColor":"blue"},{"row":2,"background":"gray","textColor":"gray"},{"cell":{"row":3,"column":2},"textColor":"#123456"}]}' \
  --revision 12 --yes

# 4. 清除全部自定义底色与文字颜色（无其他复杂特性时自动回归普通简单表格）
dtdoc doc update "<nodeId>" --mode table-style --block-id "<tableBlockId>" \
  --content '{"rules":[{"range":{"startRow":1,"endRow":3,"startColumn":1,"endColumn":3},"background":"none","textColor":"none"}]}' \
  --revision 13 --yes
```

- **颜色双轨输入与色维隔离**：内置 7 组取自钉钉原生调色板的语义色（`gray`、`blue`、`green`、`yellow`、`orange`、`red`、`purple`，底色自动映射浅底色、文字色映射高可读前景色），同时支持任意 `#RRGGBB` 十六进制色值与 `"none"` 清除；后声明规则仅覆盖显式指定的色维，省略字段保持原样。无实际变化时短路返回 `noOp: true`（零 WS、不递增修订版本）。
- **保真与安全边界**：完整保留合并结构、加粗/斜体/删除线/单线下划线、多段落、列表、批注与脚注锚点、`inlineCode`、公式及链接 `href`；选区部分横穿合并单元格或单格命中非左上角时预检阻断；空单元格改底色正常生效、改文字色跳过并在 `--dry-run` 明确提示；混合文字色在预检回显原色分布并支持整格覆盖或按段清除。写后遵循三态压缩快照核验（`verified` / `pending` / `WRITE_VERIFICATION_FAILED`），详见 [回读核验](references/error-recovery.md#段内更新的回读核验)。

### 表格合并（`--mode table-merge`，`ADR-0009`）

对既有普通简单表格与复杂保留块表格（排除 `sr: true` 分栏布局）按 1-based 可见网格坐标原地执行横向、纵向、矩形单元格合并（`merge`）与拆分为 `1×1`（`split`），支持单次原子批量合并与同批先 `split` 后 `merge` 顺序编排：

```bash
# 1. 先用 --format json --omit-raw 读取表格 blockId、可见坐标、rowSpan/colSpan 与文本预览
dtdoc doc read "<nodeId>" --format json --omit-raw

# 2. 预检：横向合并表头 + 纵向合并重复一级目录（keep-top-left）+ 矩形无损拼接（concat）
dtdoc doc update "<nodeId>" --mode table-merge --block-id "<tableBlockId>" \
  --content '{"rules":[{"action":"merge","range":{"startRow":1,"endRow":1,"startColumn":2,"endColumn":3}},{"action":"merge","range":{"startRow":2,"endRow":4,"startColumn":1,"endColumn":1},"contentPolicy":"keep-top-left"},{"action":"merge","range":{"startRow":5,"endRow":6,"startColumn":2,"endColumn":3},"contentPolicy":"concat"}]}' \
  --dry-run

# 3. 使用预检返回的 baseRevision 提交（无损合并/拆分或纯文本丢弃均无需 --force）
dtdoc doc update "<nodeId>" --mode table-merge --block-id "<tableBlockId>" \
  --content '{"rules":[{"action":"merge","range":{"startRow":1,"endRow":1,"startColumn":2,"endColumn":3}},{"action":"merge","range":{"startRow":2,"endRow":4,"startColumn":1,"endColumn":1},"contentPolicy":"keep-top-left"},{"action":"merge","range":{"startRow":5,"endRow":6,"startColumn":2,"endColumn":3},"contentPolicy":"concat"}]}' \
  --revision 12 --yes

# 4. 同批先 split 后 merge 重组，或将全部合并格拆回 1×1（无自定义着色/多块/保留元素时自动回归普通简单表格）
dtdoc doc update "<nodeId>" --mode table-merge --block-id "<tableBlockId>" \
  --content '{"rules":[{"action":"split","cell":{"row":2,"column":1}},{"action":"merge","range":{"startRow":2,"endRow":3,"startColumn":1,"endColumn":1},"contentPolicy":"keep-top-left"}]}' \
  --revision 13 --yes
```

- **内容策略（`contentPolicy`）与 `--force` 边界**：被合入非左上角单元格全空时直接合并；一旦任一被合入格非空，默认 `fail` 阻断并列出坐标，需显式声明 `concat`（行优先无损拼入左上角）或 `keep-top-left`（仅保留左上角，在 `--dry-run` 列出被丢弃预览）。无损合并、`split` 及仅丢弃纯文本的 `keep-top-left` 均无需 `--force`；仅当 `keep-top-left` 丢弃含图片、公式、批注或脚注锚点等保留元素的单元格时才置 `affectsOpaqueBlocks: true` 触发 `OPAQUE_BLOCK_PROTECTED`（须改用 `concat` 或传 `--force --yes`）。
- **几何与核验边界**：部分横穿既有合并单元格或 `split` 命中非左上角坐标时 Fail-Fast 阻断；完整包含既有合并格时直接吸收；无变化时短路返回 `noOp: true`（零 WS、不递增修订版本）。写后遵循三态压缩快照核验（`verified` / `pending` / `WRITE_VERIFICATION_FAILED`），详见 [表格合并参考](references/visual-blocks.md#五表格合并--mode-table-merge) 与 [回读核验](references/error-recovery.md#段内更新的回读核验)。

### 局部替换（`--mode replace`）

```bash
# 预览单块替换。也可用 --match "待替换的唯一文本" 定位
dtdoc doc update "<nodeId>" --mode replace --block-id "<blockId>" \
  --revision 12 --content "更新后的段落内容" --dry-run

dtdoc doc update "<nodeId>" --mode replace --block-id "<blockId>" \
  --revision 12 --content "更新后的段落内容" --yes

# 将连续七段源码地址合并为 sources.md 中的一张 GFM 表格
dtdoc doc update "<nodeId>" --mode replace --start-block-id source-1 --end-block-id source-7 \
  --revision 13 --content-file ./sources.md --dry-run

dtdoc doc update "<nodeId>" --mode replace --start-block-id source-1 --end-block-id source-7 \
  --revision 13 --content-file ./sources.md --yes
```

### 定点插入（`--mode insert`）

```bash
# 在画布流程图后新增说明
dtdoc doc update "<nodeId>" --mode insert --block-id canvas-flowchart --position after \
  --revision 14 --content "此流程已迁移至发布白板。" --dry-run

dtdoc doc update "<nodeId>" --mode insert --block-id canvas-flowchart --position after \
  --revision 14 --content "此流程已迁移至发布白板。" --yes
```

### 批量删除（`--mode delete`）

从 `doc read --with-ids` 收集不再需要的块和 `empty:true` 空段落的 ID，用一次 `delete` 清理。清行时避免以空白内容替换，也避免整篇覆写。

```bash
dtdoc doc update "<nodeId>" --mode delete --block-id example,blank-1 --block-id blank-2 \
  --revision 15 --dry-run

dtdoc doc update "<nodeId>" --mode delete --block-id example,blank-1 --block-id blank-2 \
  --revision 15 --yes

# 先预览保留块删除，逐一确认 ID、子类型与摘要
dtdoc doc update "<nodeId>" --mode delete --block-id canvas-flowchart --revision 16 --dry-run

# 确认删除并重新读取核对目标与修订版本后，定点提交
dtdoc doc update "<nodeId>" --mode delete --block-id canvas-flowchart --revision 16 --force --yes
```

### 末尾追加（`--mode append`）

在文档末尾安全追加一个或多个新文档块，不改动既有内容：

```bash
# 通过 stdin 管道传入多行 Markdown，先预览再确认写入
cat <<'EOF' | dtdoc doc update "<nodeId>" --mode append --revision 13 --dry-run
## 本周进展

- 完成接口联调
- 补充集成测试
EOF

cat <<'EOF' | dtdoc doc update "<nodeId>" --mode append --revision 13 --yes
## 本周进展

- 完成接口联调
- 补充集成测试
EOF
```

### 整篇覆写（`--mode overwrite`，高风险）

仅适用于明确需要整篇重写的场景：

```bash
# 1. 必须先 --dry-run 查看 riskSummary（含 affectsOpaqueBlocks 与 affectedOpaqueBlocks）
dtdoc doc update "<nodeId>" \
  --mode overwrite \
  --revision 14 \
  --content-file ./full-doc.md \
  --dry-run

# 2. 若文档不含保留块，传入 --yes 即可提交
dtdoc doc update "<nodeId>" --mode overwrite --revision 14 --content-file ./full-doc.md --yes

# 3. 获得移除保留块的明确授权并重新读取核对目标与修订版本后提交
dtdoc doc update "<nodeId>" --mode overwrite --revision 14 --content-file ./full-doc.md --force --yes
```

---

## 双向无损富文本块与保留块白名单（`ADR-0003`）

遵循 [`GLOSSARY.md`](GLOSSARY.md) 与 [`ADR-0003`](docs/adr/0003-lossless-rich-blocks-and-text-diagram-first.md)，仅将以下四类可与标准 Markdown 双向无损往返的富文本块归为普通**文档块（Block）**（不触发 `UNSUPPORTED_OVERWRITE_RISK`）：

| 富文本块类型 | 标准 Markdown 写法 | 钉钉原生映射 | 白名单与保留块边界 |
|---|---|---|---|
| **简单表格**（`table`） | 标准 GFM 表格（表头 + `\| --- \|` 分隔行 + 数据行），支持行内格式、行内公式、`<br>` 与 `\\|` 转义 | `table` / `tr` / `tc`（自动估算 `colsWidth` 并加粗表头） | 含合并单元格、自定义单元格底色或自定义文字颜色、单元格多段落/嵌套列表/保留元素或分栏布局（`sr: true`）的表格维持为**保留块**（清除全部自定义着色后自动恢复为简单表格） |
| **文本绘图**（`text_diagram`） | `` ```mermaid ``（及显式文本绘图语言：`plantuml`/`puml`、`graphviz`/`dot`、`d2`、`nomnoml`、`wavedrom`、`vega`、`vegalite`）围栏代码块 | `card[cardType="hetu"]` + `application/x-alidocs-plugin-text-diagram` 插件 `part` | 默认原生渲染为文本绘图卡片；需展示纯文本代码请用 `` ```text `` 或普通代码语言；已有画布型流程图（`/lct`，`application/x-alidocs-plugin-flowchart`）或插件 `part` 缺失/类型不匹配时维持为**保留块** |
| **简单高亮块**（`callout`） | Markdown Alert：`> [!NOTE]`、`> [!TIP]`、`> [!IMPORTANT]`、`> [!WARNING]`、`> [!CAUTION]` | `container[subType="colorBlocks"]`（按语义映射柔和底色；未知底色读回兜底 `NOTE`） | 支持多段落、列表、行内格式与公式；普通 `> ...` 保持标准引用；块内嵌套图片、复杂表格、内嵌卡片或评论锚点时整块安全降级为**保留块** |
| **数学公式**（行内 / 独立段） | 行内 `$...$`（首尾无空白）与独立公式段 `$$...$$`（单行/多行） | 行内 `tag[tagType="hetu"]` + `application/x-alidocs-plugin-formula` 插件 `part` | 普通货币或孤立 `$`（如 `$100`、`\$`）不误解析；支持在段落、简单表格单元格与简单高亮块中使用；缺失对应插件 `part` 时降级为**保留块** |

### 富文本块写入与块级修订示例

修改已有表格、文本绘图、高亮块或含公式段落时，统一遵循**文档块（Block）级**粒度（先 `dtdoc doc read <url|nodeId> --with-ids` 获取稳定 `blockId`，再整块 `--mode replace --block-id` 替换，不引入单元格级或图内节点级子命令）：

````bash
# 追加包含简单表格（表内公式）、Mermaid 文本绘图、高亮块与独立公式的混合内容
cat <<'EOF' | dtdoc doc update "<nodeId>" --mode append --revision 15 --yes
| 指标 | 公式 |
| --- | --- |
| 质能方程 | $E = mc^2$ |

```mermaid
flowchart LR
  Read["doc read --with-ids"] --> Replace["doc update --mode replace"]
```

> [!TIP]
> 复杂合并表格与画布型流程图会自动作为保留块保护。局部替换保留目标范围外的所有块；目标命中保留块时，须先通过 `--dry-run` 核对风险，再以 `--force --yes` 确认替换。

$$\int_0^1 x^2 \, dx = \frac{1}{3}$$
EOF

# 替换单张已有简单表格或文本绘图：先 read --with-ids 取得目标 blockId，再整块 replace
dtdoc doc update "<nodeId>" \
  --mode replace \
  --block-id "<diagramBlockId>" \
  --revision 16 \
  --content-file ./updated-diagram.md \
  --yes
````

---

## 受控写入视觉与媒体块（`ADR-0005`）

`dtdoc doc update` 的 `insert`、`append` 和 `replace` 可以在同一次更新中原子提交普通 Markdown 块和以下视觉与媒体块。这些视觉与媒体块在写入后继续归类为**受保护的保留块（Opaque Block）**。[ADR-0005](docs/adr/0005-structured-writable-opaque-blocks-and-pure-protocol-boundary.md)

- 以它们作为 `--mode insert --block-id <id> --position before|after` 锚点时**无需 `--force`**；
- 后续 `replace` / `delete` 命中它们会返回 `OPAQUE_BLOCK_PROTECTED`（退出码 `4`），`overwrite` 命中含它们的文档会返回 `UNSUPPORTED_OVERWRITE_RISK`（退出码 `4`），须展示受影响保留块并经用户确认后传 `--force --yes` 才放行。

### 1. 本地 PNG 内联图片（`/tp`）

在 Markdown 中以**独立段落**书写标准图片语法 `![alt](./path.png)`（支持 `<path with spaces>` 包裹含空格路径与可选标题）：

```bash
# 示例文件 ./docs/update-with-png.md（相对路径相对该 Markdown 文件所在目录解析）：
#   ## 系统架构
#
#   ![系统架构总览](./assets/architecture.png)
#
#   ![带空格路径示例](<./assets/data flow.png> "数据流")

# 1. --dry-run 仅执行本地文件预检并输出文件名、像素宽高与体积预览（零 STS 申请、零 OSS 上传、零 WS）
dtdoc doc update "<nodeId>" --mode insert --block-id "<headingBlockId>" --position after \
  --revision 17 --content-file ./docs/update-with-png.md --dry-run

# 2. 确认后带 --yes 执行：按顺序完成纯 HTTP 两步上传（sts_access_info + Aliyun OSS V1 签名 PUT 回调）并原子落盘
dtdoc doc update "<nodeId>" --mode insert --block-id "<headingBlockId>" --position after \
  --revision 17 --content-file ./docs/update-with-png.md --yes
```

**限制边界与写后校验**：

- **路径解析规则**：通过 `--content-file <path>` 传入时，相对路径相对该 Markdown 文件所在目录解析；通过 `--content` 或 `stdin` 传入时，相对进程当前工作目录（`cwd`）解析。
- **写前 Fail-Fast 预检**：仅接受本机已存在的非空 PNG 文件，校验前 8 字节 PNG 魔数、`IHDR` 像素宽高与体积上限（默认 **20 MiB**）；**禁止远程 `http://` / `https://` / `data:` URL**、非 PNG 格式及图文同段混排，违背时在任何网络请求前直接返回 `INVALID_ARGUMENT`。
- **防泄漏与写后回读校验**：上传全程自动脱敏网页会话 Cookie、`doc_atoken`、STS 临时凭据与 OSS 上传 URL；WS 提交后等待服务端快照压缩并纯 HTTP 回读核验每个图片块的 `src` 与 `extraData.resourceId` 已真实落盘（`snapshotCompacted: true`），失配时返回 `WRITE_VERIFICATION_FAILED` 且绝不自动重传。

### 2. 内嵌白板泳道图与流程图（`/bb`）

在 Markdown 顶层使用 `` ```dingtalk-whiteboard ``（或别名 `` ```whiteboard ``）围栏块输入面向业务语义的高层声明式 JSON（**零手算像素坐标**），由 `dtdoc` 确定性自动布局并原子提交 `card[application/x-alidocs-plugin-draw]` 及同包 `init_we_plugin` 载荷：

````bash
# 示例：在指定标题下方插入跨角色泳道图（layout: "swimlane"）
cat <<'EOF' | dtdoc doc update "<nodeId>" --mode insert --block-id "<sectionBlockId>" --position after --revision 18 --dry-run
```dingtalk-whiteboard
{
  "schemaVersion": "1.0",
  "layout": "swimlane",
  "title": "迭代研发与发布泳道图",
  "height": 640,
  "lanes": [
    { "id": "pm", "title": "产品", "color": "#1677FF" },
    { "id": "dev", "title": "开发", "color": "#00B42A" },
    { "id": "qa", "title": "测试", "color": "#FF7D00" }
  ],
  "stages": [
    { "id": "design", "title": "需求设计" },
    { "id": "delivery", "title": "研发交付" }
  ],
  "nodes": [
    { "id": "prd", "label": "输出 PRD", "laneId": "pm", "stageId": "design", "kind": "start" },
    { "id": "code", "label": "编码自测", "laneId": "dev", "stageId": "delivery", "kind": "action" },
    { "id": "qa_check", "label": "回归验收", "laneId": "qa", "stageId": "delivery", "kind": "decision" },
    { "id": "ship", "label": "灰度发布", "laneId": "pm", "stageId": "delivery", "kind": "end" }
  ],
  "edges": [
    { "from": "prd", "to": "code", "label": "评审通过" },
    { "from": "code", "to": "qa_check", "label": "提测" },
    { "from": "qa_check", "to": "ship", "label": "通过" }
  ]
}
```
EOF
````

- **两种自动布局**：
  - `layout: "swimlane"`（默认）：必填非空 `lanes`（顶部角色列，支持可选 `#RRGGBB` 主题色）与 `stages`（左侧阶段行），自动生成底层泳道 `frame` 与顶部常驻可见列头标题条，同格多节点自动纵向无重叠排布。
  - `layout: "flow"`（也可用 `` ```whiteboard `` 围栏别名）：无需 `lanes` / `stages`，按有向图拓扑分层自动从左至右排布 `start` / `action` / `decision` / `end` 节点。
- **泳道区域框**通过 `groups` 声明，每项提供 `{ id, title, startLaneId, endLaneId, startStageId, endStageId }`。按列和行的声明顺序计算范围，包含首尾。同一个节点最多落在一个区域框内。`showGridLines: false` 隐藏泳道表格框线和分隔线，默认值为 `true`。这两个选项仅用于 `swimlane`。预检命令为 `dtdoc whiteboard preview --content-file tests/fixtures/whiteboard-topology.json --svg-out ./topology.svg`。[脱敏拓扑配置](./tests/fixtures/whiteboard-topology.json)
- **严格校验与预览**：可选 `title` 与 `height`（`300..1200`，默认 `600`）；对非法 JSON、未知字段、空 `nodes`、重复 ID、悬空 `laneId`/`stageId`/`from`/`to` 引用或自环在写前直接返回 `INVALID_ARGUMENT`。`--dry-run` 零 WS 建连，并在 `addedBlocks[].whiteboard` 返回布局模式、泳道、阶段、节点数与连线数摘要。
- **只读摘要与写后回读校验**：
  - `dtdoc doc read --with-ids` / `--format json` 会将 `application/x-alidocs-plugin-draw` 卡片规范化为 `opaqueSubtype: "whiteboard"`，并自动从画布图元提取标题与节点文案生成可读 `opaqueSummary`（截断至约 100 字符）。
  - 正式 `--yes` 提交后自动执行写后纯 HTTP 回读校验（含等待服务端快照压缩 `snapshotCompacted`），核验卡片位置、插件 `part` 类型、区域框与标题的位置、预期节点文本、连接线锚点及 `ArrowMarker` 箭头。
- 将白板放在 Markdown 顶层。可在钉钉网页内编辑图元，也可用 `doc update` 经确认后替换整个白板块。

### 3. 内嵌脑图（`/nt`）

把下面的 Markdown 保存为 `mindmap.md`。每个顶层 `dingtalk-mindmap` 围栏生成一张脑图，钉钉按 `children` 顺序自动排版。`schemaVersion` 为 `"1.0"`，每个主题的 `text` 必须包含非空白字符。省略 `children` 或传空数组都表示叶子，同名主题可以重复。

````markdown
```dingtalk-mindmap
{
  "schemaVersion": "1.0",
  "root": {
    "text": "发布计划",
    "children": [
      { "text": "准备", "children": [{ "text": "核对清单" }] },
      { "text": "发布" }
    ]
  }
}
```
````

先用 `--with-ids` 获取锚点的 `blockId` 和最新 `revision`，核对预览的 `addedBlocks` 后将 `--dry-run` 改为 `--yes` 提交。

```bash
dtdoc doc read '<nodeId>' --with-ids
dtdoc doc update '<nodeId>' --mode insert --block-id '<blockId>' --position after \
  --revision '<revision>' --content-file ./mindmap.md --dry-run
dtdoc doc read '<nodeId>' --format json --omit-raw
```

JSON 读取的 `data.blocks[]` 中，脑图块的 `opaqueSubtype` 为 `"mindmap"`，`mindmap` 返回与输入同形的有序主题树。Markdown 占位符、`--with-ids` 和 `--summary` 提供短摘要。插件数据缺失或无法解析时，仍可用块 ID 定位该保留块。

写后纯 HTTP 回读核对主题文字、父子关系和同级顺序。可以在钉钉网页中编辑单个主题，或经确认后使用 `--mode replace --force --yes` 替换整张脑图。

### 4. 原生画布流程图（`/lct`）

把下面的 Markdown 保存为 `flowchart.md`。每个顶层 `dingtalk-flowchart` 围栏生成一张流程图。泳道按声明顺序从左到右排列，节点与连线由 CLI 自动布局。

````markdown
```dingtalk-flowchart
{
  "schemaVersion": "1.0",
  "lanes": [
    { "id": "product", "text": "产品" },
    { "id": "development", "text": "开发" },
    { "id": "test", "text": "测试" }
  ],
  "nodes": [
    { "id": "start", "laneId": "test", "type": "start", "text": "提交验收" },
    { "id": "review", "laneId": "test", "type": "decision", "text": "验收通过？" },
    { "id": "fix", "laneId": "development", "type": "action", "text": "修复问题" },
    { "id": "end", "laneId": "product", "type": "end", "text": "确认发布" }
  ],
  "edges": [
    { "source": "start", "target": "review" },
    { "source": "review", "target": "end", "label": "是" },
    { "source": "review", "target": "fix", "label": "否" },
    { "source": "fix", "target": "review" }
  ]
}
```
````

`lanes` 和 `nodes` 至少各有一项，泳道与节点的 `id` 必须唯一，`text` 为非空白纯文本。节点类型为 `start`、`action`、`decision` 或 `end`。每个节点的 `laneId` 引用泳道，连线的 `source` 和 `target` 引用节点，`label` 可省略。

先读取锚点和修订版本。检查 `addedBlocks[].flowchart` 中的泳道、节点归属及分支，再把 `--dry-run` 改为 `--yes` 提交。

```bash
dtdoc doc read '<nodeId>' --with-ids
dtdoc doc update '<nodeId>' --mode insert --block-id '<blockId>' --position after \
  --revision '<revision>' --content-file ./flowchart.md --dry-run
dtdoc doc read '<nodeId>' --format json --omit-raw
```

JSON 回读中可解析的流程图块带有 `opaqueSubtype: "flowchart"` 和 `flowchart` 字段。以同一次回读的 ID 核对连线端点和泳道归属。网页编辑器保存时可能重新分配 ID。可在网页编辑器中调整泳道、移动节点和修改分支。CLI 支持 `append`、`insert` 与整块 `replace`，替换已有流程图须先确认保留块风险，再使用 `--force --yes`。

### 5. 内嵌路线图（`/lxt`）

将路线图写成 Markdown 顶层的 `dingtalk-roadmap` JSON 围栏。可通过 `doc update` 定点插入、追加或整块替换。如需替换已有路线图，先核对保留块影响，再用 `--force --yes` 提交。网页端支持拖动或编辑单项。

````markdown
```dingtalk-roadmap
{
  "timeZone": "Asia/Shanghai",
  "phases": [
    {
      "title": "准备",
      "items": [{ "title": "验收", "startDate": "2026-12-10", "endDate": "2026-12-12" }]
    },
    { "title": "发布", "items": [] }
  ],
  "milestones": [{ "title": "上线", "date": "2026-12-14" }]
}
```
````

`timeZone` 必须是 IANA 时区名。事项和里程碑日期使用该时区的 `YYYY-MM-DD` 日历日。事项包含起止两日，示例中的「验收」共三天，起止同日时占一天。里程碑适用于整张路线图。

`doc update --dry-run` 的 `data.addedBlocks[].roadmap` 与 `doc read --format json --omit-raw` 的 `data.blocks[].roadmap` 使用同样的结构。回读按原输入时区解释网页保存的时间戳，旧卡片仍可用保留块摘要定位。网页端按浏览器时区显示日期。

---

## 内置安全护栏

1. **修订版本校验（`--revision`）**：CLI 在规划前比对传入的修订版本与最新 HTTP 读取结果。块级更新的 `--force` 会跳过这一步，WebSocket 仍基于本次读取的 `contextVersion` 检测提交期间的并发冲突。使用 `--force` 前应重新读取并核对目标和修订版本。
2. **保留块护栏**：`replace` 或 `delete` 会移除保留块时，实际提交默认返回 `OPAQUE_BLOCK_PROTECTED`。`overwrite` 保留原错误码 `UNSUPPORTED_OVERWRITE_RISK`。两类错误的 `details.affectedOpaqueBlocks` 均提供受影响的块 ID、类型及可用的子类型与摘要。确认移除后需带 `--force --yes`。
3. **预览与确认（`--dry-run` / `--yes`）**。`--dry-run` 走纯 HTTP，零 STS/OSS 上传、零 WebSocket 建连、零写入。预览会校验修订版本、目标、本地 PNG、白板、脑图、画布流程图和路线图规格，并返回 `targetBlocks`、`addedBlocks`、适用时的 `removedBlocks` / `removedBlockCount` 与风险计划。正式提交须带 `--yes`。
4. **写后自动回读校验**。每次 WebSocket 提交收到 `ack` 后，通过 HTTP 核对修订版本递增、服务端快照压缩状态（`verification.snapshotCompacted`）以及新增块（含 PNG 媒体标识、白板节点与连线、脑图主题树、流程图泳道与分支、路线图阶段与日期）、移除块、插件内容和非目标块的完整性。成功返回 `data.applied: true`、`data.verified: true` 和 `data.newRevision`。
5. **全局凭据脱敏**：`stdout`、`stderr`、错误详情与堆栈均经过 `SecretRedactor`，保护 Cookie、`doc_atoken`、`XSRF-TOKEN`、`accessToken`、STS 临时凭据与 WS `token` 等凭据。

### 错误码与退出码

| 错误码 | 退出码 | 含义 |
|---|---:|---|
| `INVALID_ARGUMENT` | 2 | 参数无效、内容为空、删除目标覆盖全部顶层块，或 `doc rename` 标题为空/含控制字符/超 255 字符/被服务端命名规则拒绝 |
| `INVALID_NODE_REF` | 2 | 文档 URL 或 `nodeId` 无效 |
| `AUTH_MISSING` | 3 | 缺少网页会话 |
| `AUTH_EXPIRED` | 3 | 网页会话过期 |
| `REVISION_CONFLICT` | 4 | 正文修订版本冲突、提交期间并发冲突，或 `doc rename` 的 `--expected-title` 与当前文档标题不匹配 |
| `OPAQUE_BLOCK_PROTECTED` | 4 | `replace` / `delete` 会移除保留块，或 `table-merge` 的 `keep-top-left` 将丢弃含保留元素的单元格，须经确认并传 `--force --yes` |
| `UNSUPPORTED_OVERWRITE_RISK` | 4 | `overwrite` 会移除保留块，须经确认并传 `--force --yes` |
| `CONFIRMATION_REQUIRED` | 4 | 通过写前检查后的实际写入或改名缺少 `--yes`（`doc rename` 同名幂等不触发） |
| `TARGET_NOT_FOUND` | 5 | 指定的文档节点或块不存在，或 `--match` 未命中可编辑块 |
| `AMBIGUOUS_MATCH` | 5 | `--match` 命中多个可编辑块 |
| `UNSUPPORTED_CONTENT_TYPE` | 5 | 文档节点超出当前支持范围（非 `adoc`） |
| `WRITE_VERIFICATION_FAILED` | 6 | 写后 HTTP 回读结果与计划不符（含正文 WS 写入与 `doc rename` 标题回读） |
| `PROTOCOL_ERROR` | 6 | 请求、提交或协议响应异常 |

提交异常后，先执行 `dtdoc doc read <url|nodeId> --with-ids` 核对文档状态再决定是否重试。

---

## 运行测试与手工线上冒烟校验

### 自动化测试（零外网请求）

默认测试套件全部针对本地内存级 `FakeAlidocsServer`（HTTP + WebSocket）与临时目录会话文件运行，**不会触发任何真实钉钉网络请求**：

```bash
npm run check   # 等价于 npm run lint && npm run typecheck && npm test && npm run build
git config core.hooksPath .githooks   # 可选：启用提交前本地 lint/typecheck/安全守门钩子
```

### 手工线上冒烟校验（Live Smoke）

独立于 `npm test` 提供手工线上冒烟脚本，用于在个人测试文档上随时探测钉钉线上协议是否发生漂移。该脚本**严格只读 + `--dry-run`（零 WebSocket 建连、零文档修改）**，依次校验 `auth status` → `doc read --with-ids` → `doc read --format json` → `doc update --mode append --dry-run` → `doc update --mode overwrite --dry-run`，同时检查 `transport: "http"`、权威 `revision` 与零凭据泄露：

- **四类无损富文本块与多 `part` 增量折叠校验（`ADR-0003`）**：当测试文档包含**简单表格**（`table`）、**文本绘图**（`text_diagram`，如 `` ```mermaid `` / `` ```plantuml ``）、**简单高亮块**（`callout`）或**数学公式**（`$...$` / `$$...$$`）时，`doc read --with-ids` 与 `--format json` 会验证同文档包插件 `part` 的 `init_we_plugin` / `set_data` 增量折叠结果，并将其识别为普通**文档块（Block）**（`opaque: false`）。
- **整篇覆写风险与保留块护栏语义（`GLOSSARY.md`）**：`doc update --mode overwrite --dry-run` 会核对 `riskSummary.affectsOpaqueBlocks`、`requiresForce` 与读取结果 `hasOpaqueBlocks` 完全一致——仅含普通文本与上述四类无损富文本块的文档报告 `affectsOpaqueBlocks: false` / `requiresForce: false`（正式执行 `--mode overwrite --yes` 无需 `--force`）；仅当文档包含**保留块（Opaque Block）**（如复杂合并/着色表格、分栏布局、画布型流程图 `/lct`、嵌套保留元素或含 `hr` 的高亮块、缺失/类型不匹配插件 `part`、图片或评论挂载块）时才报告 `affectsOpaqueBlocks: true` / `requiresForce: true`（未带 `--force` 正式覆写将返回 `UNSUPPORTED_OVERWRITE_RISK` 阻断）。

- **沙盒写入与 `doc rename` 往返闭环回归（`smoke:live:write -- --allow-write`）**：显式 opt-in 脚本，在个人沙盒文档上自动执行两段闭环验收——（1）`doc rename` 往返闭环：记录当前**文档标题** → `--dry-run` 预检 → 改名为带 `[dtdoc-smoke]` 标识的临时标题并验证 `applied: true` / `verified: true` → 在 `finally` 块中无条件自动恢复原标题并再次回读核验（即使后续正文覆写或快照压缩中途发生异常，或传入 `--no-restore`，文档标题仍始终自动还原，不污染沙盒文档原名）；（2）全语法正文覆写与服务端快照压缩（`appliedDeltaCount === 0`）无损验收，并在测后自动恢复原文档正文（`--no-restore` 仅保留正文夹具）。

```bash
# 方式 1：命令行传入测试文档 URL 或 nodeId
npm run smoke:live -- "https://alidocs.dingtalk.com/i/nodes/<你的测试文档nodeId>"

# 方式 2：通过环境变量指定测试文档
DTDOC_SMOKE_DOC="https://alidocs.dingtalk.com/i/nodes/<你的测试文档nodeId>" npm run smoke:live

# 可选：跳过 overwrite --dry-run 探测
npm run smoke:live -- "<nodeId>" --skip-overwrite-dry-run

# 沙盒写入回归（含 doc rename 往返闭环 + finally 自动还原原标题 + 正文快照压缩回归；需 --allow-write，默认读取本地 gitignored .env.local 中的 DTDOC_SMOKE_DOC）
cp .env.example .env.local   # 在 .env.local 填入个人沙盒文档链接（绝不提交到 Git）
npm run smoke:live:write -- --allow-write

# 可选按套件回归 inline / table-style / table-merge 或全套件 all（临时块在 finally 自动清理）
npm run smoke:live:write -- --allow-write --suite table-merge
npm run smoke:live:write -- --allow-write --suite all
```

---

## 在 AI Agent 中挂载本 Skill

仓库根目录的 [`SKILL.md`](SKILL.md) 遵循标准 Agent Skill 规范（含 YAML frontmatter `name`、`description` 及最小执行契约）。

### 前置准备

1. 在本机完成构建并确保 `dtdoc` 在全局 `PATH` 中可执行：
   ```bash
   npm ci && npm run build && npm link
   which dtdoc
   ```
2. 完成一次本机扫码登录并确认会话有效：
   ```bash
   dtdoc auth login
   dtdoc auth status
   ```

### 挂载方式（按所用 Agent 选择其一）

- **Antigravity / 通用 `~/.agents/skills/` 生态**（软链接整个仓库目录，便于随 `git pull` 自动更新）：
  ```bash
  mkdir -p ~/.agents/skills
  ln -s "$(pwd)" ~/.agents/skills/dingtalk-docs-skill
  ```
- **Claude Code**：
  ```bash
  mkdir -p ~/.claude/skills
  ln -s "$(pwd)" ~/.claude/skills/dingtalk-docs-skill
  ```
- **Codex**：
  ```bash
  mkdir -p ~/.codex/skills
  ln -s "$(pwd)" ~/.codex/skills/dingtalk-docs-skill
  ```
- **Cursor**：
  - 将仓库目录链接或复制到 `~/.cursor/skills/dingtalk-docs-skill`（或当前工作区的 `.cursor/skills/dingtalk-docs-skill`），确保目录内包含 `SKILL.md`。

挂载完成后，向 Agent 提供钉钉文字文档链接（`https://alidocs.dingtalk.com/i/nodes/<nodeId>`）并描述读取或修改意图。Agent 按 `SKILL.md` 调用 `dtdoc` 读写普通 Markdown、富文本、本地 PNG、内嵌白板、内嵌脑图、原生画布流程图和内嵌路线图。

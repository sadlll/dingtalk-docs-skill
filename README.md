# dingtalk-docs-skill（`dtdoc`）

面向 AI Agent 与开发者的钉钉网页版**文字文档（`adoc`）**读写与安全更新 CLI 工具及 Agent Skill。

在企业未开放钉钉开放平台应用授权（无法使用官方 `dws` CLI 与服务端 OpenAPI）的场景下，本项目通过用户本机钉钉网页版扫码产生的**网页会话（Web Session）**，以**纯 HTTP 读取 + Node.js 原生 WebSocket 增量写入**完成单篇文字文档的亚秒级原地更新，并内置乐观锁、保留块防误覆盖与写后回读校验等安全护栏。

> 领域术语定义见 [`GLOSSARY.md`](GLOSSARY.md)。核心架构决策见 [`ADR-0001`](docs/adr/0001-web-session-http-first-with-playwright-fallback.md)（纯 HTTP/WS 协议与 Playwright 职责边界）、[`ADR-0002`](docs/adr/0002-single-document-node-scope-first.md)（首期单文档节点边界）、[`ADR-0003`](docs/adr/0003-lossless-rich-blocks-and-text-diagram-first.md)（富文本块白名单）与 [`ADR-0004`](docs/adr/0004-atomic-block-crud-and-opaque-observability.md)（块级更新与保留块保护）。

---

## 核心特性与产品边界

- **零企业开放平台授权**：复用用户本机网页会话访问当前账号有权限的**文档节点（Document Node）**，同时兼容知识库内文档与个人文档空间文档。
- **日常读写零浏览器依赖**：
  - `dtdoc doc read`：100% 纯 HTTP 读取（`GET /i/nodes/<nodeId>` → `POST /api/document/data` → `GET /api/collab/v2/getDeltasWithVersion`），自动按版本升序折叠主文档 `body` 及同文档包插件 `part` 的未合并增量（`init_we_plugin` / `set_data`），计算权威**修订版本（Revision）**。
  - `dtdoc doc update` 支持末尾追加（`append`）、定点插入（`insert`）、单块或区间替换（`replace`）、块级删除（`delete`）和整篇覆写（`overwrite`）。实际更新通过 Node.js 原生 WebSocket 提交一个增量批次，包含主文档操作及关联插件 `init_we_plugin`，随后通过 HTTP 回读校验。
  - `playwright-core` 仅在 `dtdoc auth login` 时复用本机 Google Chrome 完成一次性扫码登录，不下载额外浏览器二进制。
- **四类富文本块双向无损读写（`ADR-0003`）**：除标准标题、段落、列表、引用与代码块外，支持**简单表格**（GFM 表格）、**文本绘图**（`` ```mermaid ``）、**简单高亮块**（Markdown Alert）与**数学公式**（`$...$` / `$$...$$`）与钉钉原生块的双向无损往返；同时严格通过白名单将复杂表格、画布型流程图（`/lct`）、嵌套保留元素的高亮块等归入**保留块（Opaque Block）**加以保护。
- **明确的产品边界（`ADR-0002`）**：
  - 仅支持通过已知 URL（`https://alidocs.dingtalk.com/i/nodes/<nodeId>`）或 `nodeId` 操作单篇**已有**文字文档（`adoc`）。
  - 不包含知识库空间枚举、目录树浏览/新建/移动/删除、协作者权限与分享管理，也不包含电子表格（`axls`）、多维表（`able`）、脑图（`amind`）、白板（`adraw`）等非 `adoc` 内容类型（已通过**内容适配器（Content Adapter）**预留后续扩展边界）。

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

# 输出完整结构化 JSON 块模型（保留块可含 opaqueSubtype、opaqueSummary，原始 JSONML 在 raw 字段）
dtdoc doc read "<nodeId>" --format json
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

### 五种更新模式（`doc update`）

| 模式 | 定位参数 | 内容 | 保留块规则 |
|---|---|---|---|
| `append` | 省略定位 | 必填 | 在末尾新增内容 |
| `insert` | 单个 `--block-id` 或唯一 `--match`，加必填 `--position before\|after` | 必填 | 可用 ID 锚定保留块，无需 `--force` |
| `replace` | 单个 `--block-id`、唯一 `--match` 或 `--start-block-id` 与 `--end-block-id` | 必填 | 移除保留块须传 `--force` |
| `delete` | 一个或多个 `--block-id`、唯一 `--match` 或 `--start-block-id` 与 `--end-block-id` | 拒绝内容参数，跳过标准输入 | 删除保留块须传 `--force`，且必须保留至少一个顶层块 |
| `overwrite` | 省略定位 | 必填 | 文档含保留块时须传 `--force` |

- 各模式共用 `--revision <rev>`、`--dry-run`、`--yes` 和 `--force`。只有 `insert` 接受 `--position`。
- 定位方式互斥。`--match` 在可编辑块的纯文本中做子串匹配，须唯一命中。区间包含两端，起点必须在终点之前或与终点相同。`insert` 和单块 `replace` 的 `--block-id` 只接受一个非空、不含逗号的 ID。`delete` 支持逗号分隔、重复传入 `--block-id` 或将两种写法合用。遇到空 ID、重复 ID 或缺失目标时整体拒绝。
- 写入内容时使用 `--content <md>`、`--content-file <path>` 或标准输入提供非空 Markdown，两个内容参数互斥。
- 用 `doc read --with-ids` 得到最新的 `revision` 和块 ID。使用相同的内容、定位参数与修订版本先带 `--dry-run` 预览，确认后改用 `--yes` 提交。以下示例中的修订版本和块 ID 均需换成实际读到的值。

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
| **简单表格**（`table`） | 标准 GFM 表格（表头 + `\| --- \|` 分隔行 + 数据行），支持行内格式、行内公式、`<br>` 与 `\\|` 转义 | `table` / `tr` / `tc`（自动估算 `colsWidth` 并加粗表头） | 含合并单元格、自定义单元格背景色/样式、单元格多段落/嵌套列表/保留元素或分栏布局（`sr: true`）的表格维持为**保留块** |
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

## 内置安全护栏

1. **修订版本校验（`--revision`）**：CLI 在规划前比对传入的修订版本与最新 HTTP 读取结果。`--force` 会跳过这一步，WebSocket 仍基于本次读取的 `contextVersion` 检测提交期间的并发冲突。使用 `--force` 前应重新读取并核对目标和修订版本。
2. **保留块护栏**：`replace` 或 `delete` 会移除保留块时，实际提交默认返回 `OPAQUE_BLOCK_PROTECTED`。`overwrite` 保留原错误码 `UNSUPPORTED_OVERWRITE_RISK`。两类错误的 `details.affectedOpaqueBlocks` 均提供受影响的块 ID、类型及可用的子类型与摘要。确认移除后需带 `--force --yes`。
3. **预览与确认（`--dry-run` / `--yes`）**：`--dry-run` 走纯 HTTP，零 WebSocket 建连、零写入。它会执行修订版本和目标校验，并返回 `targetBlocks`、`addedBlocks`、适用时的 `removedBlocks` / `removedBlockCount` 与风险计划，即使该计划须用 `--force` 才能提交。正式提交通过写前检查后仍须带 `--yes`。
4. **写后自动回读校验**：每次 WebSocket 提交收到 `ack` 后，通过 HTTP 核对修订版本递增及新增、移除、插件内容和非目标块的完整性，具体检查随模式而定。成功返回 `data.applied: true`、`data.verified: true` 和 `data.newRevision`。
5. **全局凭据脱敏**：`stdout`、`stderr`、错误详情与堆栈均经过 `SecretRedactor`，保护 Cookie、`doc_atoken`、`XSRF-TOKEN`、`accessToken` 与 WS `token` 等凭据。

### 错误码与退出码

| 错误码 | 退出码 | 含义 |
|---|---:|---|
| `INVALID_ARGUMENT` | 2 | 参数无效、内容为空或删除目标覆盖全部顶层块 |
| `INVALID_NODE_REF` | 2 | 文档 URL 或 `nodeId` 无效 |
| `AUTH_MISSING` | 3 | 缺少网页会话 |
| `AUTH_EXPIRED` | 3 | 网页会话过期 |
| `REVISION_CONFLICT` | 4 | 写前修订版本不符或提交期间检测到并发冲突 |
| `OPAQUE_BLOCK_PROTECTED` | 4 | `replace` 或 `delete` 会移除保留块，须经确认并传 `--force --yes` |
| `UNSUPPORTED_OVERWRITE_RISK` | 4 | `overwrite` 会移除保留块，须经确认并传 `--force --yes` |
| `CONFIRMATION_REQUIRED` | 4 | 通过写前检查后的实际提交缺少 `--yes` |
| `TARGET_NOT_FOUND` | 5 | 指定的块不存在或 `--match` 未命中可编辑块 |
| `AMBIGUOUS_MATCH` | 5 | `--match` 命中多个可编辑块 |
| `UNSUPPORTED_CONTENT_TYPE` | 5 | 文档节点超出当前支持范围 |
| `WRITE_VERIFICATION_FAILED` | 6 | 写后 HTTP 回读结果与计划不符 |
| `PROTOCOL_ERROR` | 6 | 请求、提交或协议响应异常 |

提交异常后，先执行 `dtdoc doc read <url|nodeId> --with-ids` 核对文档状态再决定是否重试。

---

## 运行测试与手工线上冒烟校验

### 自动化测试（零外网请求）

默认测试套件全部针对本地内存级 `FakeAlidocsServer`（HTTP + WebSocket）与临时目录会话文件运行，**不会触发任何真实钉钉网络请求**：

```bash
npm run check   # 等价于 npm run typecheck && npm test && npm run build
```

### 手工线上冒烟校验（Live Smoke）

独立于 `npm test` 提供手工线上冒烟脚本，用于在个人测试文档上随时探测钉钉线上协议是否发生漂移。该脚本**严格只读 + `--dry-run`（零 WebSocket 建连、零文档修改）**，依次校验 `auth status` → `doc read --with-ids` → `doc read --format json` → `doc update --mode append --dry-run` → `doc update --mode overwrite --dry-run`，同时检查 `transport: "http"`、权威 `revision` 与零凭据泄露：

- **四类无损富文本块与多 `part` 增量折叠校验（`ADR-0003`）**：当测试文档包含**简单表格**（`table`）、**文本绘图**（`text_diagram`，如 `` ```mermaid `` / `` ```plantuml ``）、**简单高亮块**（`callout`）或**数学公式**（`$...$` / `$$...$$`）时，`doc read --with-ids` 与 `--format json` 会验证同文档包插件 `part` 的 `init_we_plugin` / `set_data` 增量折叠结果，并将其识别为普通**文档块（Block）**（`opaque: false`）。
- **整篇覆写风险与保留块护栏语义（`GLOSSARY.md`）**：`doc update --mode overwrite --dry-run` 会核对 `riskSummary.affectsOpaqueBlocks`、`requiresForce` 与读取结果 `hasOpaqueBlocks` 完全一致——仅含普通文本与上述四类无损富文本块的文档报告 `affectsOpaqueBlocks: false` / `requiresForce: false`（正式执行 `--mode overwrite --yes` 无需 `--force`）；仅当文档包含**保留块（Opaque Block）**（如复杂合并/着色表格、分栏布局、画布型流程图 `/lct`、嵌套保留元素或含 `hr` 的高亮块、缺失/类型不匹配插件 `part`、图片或评论挂载块）时才报告 `affectsOpaqueBlocks: true` / `requiresForce: true`（未带 `--force` 正式覆写将返回 `UNSUPPORTED_OVERWRITE_RISK` 阻断）。

```bash
# 方式 1：命令行传入测试文档 URL 或 nodeId
npm run smoke:live -- "https://alidocs.dingtalk.com/i/nodes/<你的测试文档nodeId>"

# 方式 2：通过环境变量指定测试文档
DTDOC_SMOKE_DOC="https://alidocs.dingtalk.com/i/nodes/<你的测试文档nodeId>" npm run smoke:live

# 可选：跳过 overwrite --dry-run 探测
npm run smoke:live -- "<nodeId>" --skip-overwrite-dry-run

# 沙盒写入与服务端快照压缩回归（显式 opt-in，需 --allow-write；默认自动读取本地 gitignored .env.local 中的 DTDOC_SMOKE_DOC，并在测后恢复原文档）
cp .env.example .env.local   # 在 .env.local 填入个人沙盒文档链接（绝不提交到 Git）
npm run smoke:live:write -- --allow-write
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

挂载完成后，直接向 Agent 提供钉钉文字文档链接（`https://alidocs.dingtalk.com/i/nodes/<nodeId>`）并描述读取或修改意图，Agent 将自动遵循 `SKILL.md` 中的安全读写、四类富文本块语法与防魔改契约调用 `dtdoc`。

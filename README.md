# dingtalk-docs-skill（`dtdoc`）

面向 AI Agent 与开发者的钉钉网页版**文字文档（`adoc`）**读写与安全更新 CLI 工具及 Agent Skill。

在企业未开放钉钉开放平台应用授权（无法使用官方 `dws` CLI 与服务端 OpenAPI）的场景下，本项目通过用户本机钉钉网页版扫码产生的**网页会话（Web Session）**，以**纯 HTTP 读取 + Node.js 原生 WebSocket 增量写入**完成单篇文字文档的亚秒级原地更新，并内置乐观锁、保留块防误覆盖与写后回读校验等安全护栏。

> 领域术语定义见 [`GLOSSARY.md`](GLOSSARY.md)；核心架构决策见 [`ADR-0001`](docs/adr/0001-web-session-http-first-with-playwright-fallback.md)（纯 HTTP/WS 协议与 Playwright 职责边界）、[`ADR-0002`](docs/adr/0002-single-document-node-scope-first.md)（首期单文档节点边界）与 [`ADR-0003`](docs/adr/0003-lossless-rich-blocks-and-text-diagram-first.md)（无损往返富文本块白名单与文本绘图优先方案）。

---

## 核心特性与产品边界

- **零企业开放平台授权**：复用用户本机网页会话访问当前账号有权限的**文档节点（Document Node）**，同时兼容知识库内文档与个人文档空间文档。
- **日常读写零浏览器依赖**：
  - `dtdoc doc read`：100% 纯 HTTP 读取（`GET /i/nodes/<nodeId>` → `POST /api/document/data` → `GET /api/collab/v2/getDeltasWithVersion`），自动按版本升序折叠主文档 `body` 及同文档包插件 `part` 的未合并增量（`init_we_plugin` / `set_data`），计算权威**修订版本（Revision）**。
  - `dtdoc doc update`：100% Node.js 原生 WebSocket（`wss://collab-ws.dingtalk.com/ws/editing/v3.2`）提交明文 JSONML 增量操作（含同批次插件 `init_we_plugin` 原子提交），支持 `replace`（局部精准替换）、`append`（末尾追加）、`overwrite`（整篇覆写）三种**更新模式（Update Mode）**。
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

# 输出完整结构化 JSON 块模型（含 opaque、opaqueReason、raw JSONML 等）
dtdoc doc read "<nodeId>" --format json
```

### 局部精准替换（`--mode replace`，首选写入模式）

仅替换单个目标**文档块（Block）**，文档内其余普通块与**保留块（Opaque Block）**保持 100% 原样无损：

```bash
# 1. 先用 --dry-run 预览变更计划（零 WebSocket 建连、零远端写入）
dtdoc doc update "<nodeId>" \
  --mode replace \
  --block-id "<blockId>" \
  --revision 12 \
  --content "更新后的段落内容，支持 **加粗**、\`行内代码\` 与 [链接](https://example.com)" \
  --dry-run

# 2. 确认预览无误后，传入 --yes 提交写入并自动执行写后纯 HTTP 回读校验
dtdoc doc update "<nodeId>" \
  --mode replace \
  --block-id "<blockId>" \
  --revision 12 \
  --content "更新后的段落内容" \
  --yes

# 也可通过 --match 按唯一纯文本定位目标块（命中多块返回 AMBIGUOUS_MATCH，默认跳过保留块）
dtdoc doc update "<nodeId>" \
  --mode replace \
  --match "待替换的唯一文本" \
  --revision 12 \
  --content-file ./section.md \
  --yes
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

# 3. 若文档含复杂表格/画布型流程图/图片/白板卡片等保留块，默认返回 UNSUPPORTED_OVERWRITE_RISK 阻断；
#    仅在明确知晓将永久删除保留块时，显式同时传入 --force --yes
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

修改已有表格、文本绘图、高亮块或含公式段落时，统一遵循**文档块（Block）级**粒度（先 `dtdoc doc read --with-ids` 获取稳定 `blockId`，再整块 `--mode replace --block-id` 替换，不引入单元格级或图内节点级子命令）：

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
> 复杂合并表格与画布型流程图会自动作为保留块保护，局部替换不会触碰它们。

$$\int_0^1 x^2 \, dx = \frac{1}{3}$$
EOF

# 替换单张已有表格或流程图：先 read --with-ids 取得目标 blockId，再整块 replace
dtdoc doc update "<nodeId>" \
  --mode replace \
  --block-id "<diagramBlockId>" \
  --revision 16 \
  --content-file ./updated-diagram.md \
  --yes
````

---

## 内置安全护栏

1. **乐观锁修订版本校验（`--revision`）**：写前校验本地预期 `revision` 与远端最新修订版本是否一致，WS 提交时同步携带 `contextVersion`；任一环节检测到并发修改即返回 `REVISION_CONFLICT`（退出码 `4`）。
2. **保留块（Opaque Block）无损保护**：含合并单元格/自定义着色/多块单元格的复杂表格、分栏布局（`sr: true`）、含嵌套保留元素的高亮块、画布型流程图（`/lct`）、内嵌白板/脑图/路线图/电子表格卡片、附件、内嵌图片、@提及、脚注及评论挂载块等无法无损往返的复杂块，在 Markdown 中以 `<!-- block:<blockId> type:<type> -->` 显式占位；`--mode replace` 与 `--mode append` 不触碰非目标保留块，`--mode overwrite` 命中保留块时默认以 `UNSUPPORTED_OVERWRITE_RISK` 拦截（仅含普通文本与上述四类无损富文本块的文档可直接放行）。
3. **写前预览与确认门禁（`--dry-run` / `--yes`）**：`--dry-run` 仅走纯 HTTP 返回变更计划与风险摘要；实际提交未传 `--yes` 时一律返回 `CONFIRMATION_REQUIRED`，绝不静默写入。
4. **写后自动回读校验**：每次 WebSocket 提交收到 `ack` 后，自动再走一次纯 HTTP 读取，核对修订版本递增、主文档新增/替换块（含表格单元格与高亮块文本）、关联插件 `part` 载荷（文本绘图 `code`、公式 `formula`）及非目标保留块全部真实落地，否则返回 `WRITE_VERIFICATION_FAILED`。
5. **全局凭据脱敏**：所有 `stdout`、`stderr`、错误详情与堆栈均经过 `SecretRedactor` 脱敏，确保 Cookie、`doc_atoken`、`XSRF-TOKEN`、`accessToken` 与 WS `token` 参数零泄露。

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

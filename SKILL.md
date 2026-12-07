---
name: dingtalk-docs-skill
description: 钉钉网页版文字文档（adoc）读写、文档标题重命名与安全更新。通过本机网页会话读取单篇文档，并用 dtdoc 纯 HTTP 修改文档标题（doc rename）或执行末尾追加、定点插入、单块或区间替换、批量删除、整篇覆写。适用于已知文档节点。
metadata:
  cli_version: ">=0.1.0"
  requires:
    bins:
      - dtdoc
---

# 钉钉网页版文字文档 Skill（`dtdoc`）

## 最小执行契约

- 统一使用 `dtdoc`；stdout 始终为单行结构化 JSON（`ok: true/false`），按真实返回字段判定状态，不凭退出码宣称成功。
- 严格复用命令返回的真实 `nodeId`、`blockId` 与 `revision`，不猜测任何参数、块标识或修订版本。
- **凭据零暴露**：绝不读取、打印、记录或向用户索要 Cookie、`doc_atoken`、`XSRF-TOKEN`、`accessToken` 或 `DINGTALK_COOKIE` 原文；需认证时只提示用户在本机终端执行 `dtdoc auth login`。
- **工具边界与防魔改纪律**：遇到 `dtdoc` 尚未支持的块类型（如画布型流程图 `/lct`、内嵌脑图 `/nt`、路线图 `/lxt`、复杂合并/着色表格、分栏布局、非 PNG 图片或附件等）时，必须直接向用户说明能力边界或改用受支持的标准 Markdown / 声明式语法；**严禁复制、临时魔改 `dtdoc` 本机源码，或绕过 CLI 私自拼接未验证的私有 JSONML 协议载荷**。
- **写操作与确认门禁（对齐钉钉官方 `dws`）**：同一文档串行维护（Plan → Execute → Observe → Iterate），写前按需定锚并用 `--dry-run` 预检风险。原请求已明确目标文档、修改动作与范围且无保留块损失或歧义时，直接带 `--yes` 提交；命中保留块移除、高风险覆盖或范围不明时，先向用户展示简明操作摘要，获明确确认后再加 `--yes`（或 `--force --yes`）执行；禁止靠不带 `--yes` 试探门禁，答复时明确区分完成、待确认、阻塞或失败。

## Golden Route（唯一命令路由）

| 用户意图 | 唯一推荐入口 | 关键边界 |
|---|---|---|
| 检查本机网页会话是否有效 | `dtdoc auth status` | 纯 HTTP 探活（`transport: "http"`），核验 `data.authenticated === true` |
| 采集或刷新本机网页会话 | `dtdoc auth login [--timeout <ms>]` | 拉起本机 Chrome 扫码登录并落盘为 `0600` 会话文件；仅在需要人机扫码时提示用户执行 |
| 清除本机网页会话 | `dtdoc auth logout` | 删除本地会话文件；若环境设置了 `DINGTALK_COOKIE`，会报告 `envFallbackActive: true` |
| 读取单篇文字文档（`adoc`） | `dtdoc doc read <url\|nodeId> [--format markdown\|json] [--with-ids] [--omit-raw]` | 写前必加 `--with-ids` 获取 `revision` 与 `blockId`；仅需块元信息且想省 token 时用 `--format json --omit-raw` |
| 修改文档标题（Document Title） | `dtdoc doc rename <url\|nodeId> --title <newTitle> [--expected-title <oldTitle>] [--dry-run] [--yes]` | 100% 纯 HTTP 修改 `adoc` 元数据标题（`ADR-0006`，零浏览器兜底、不改正文与 `revision`）；仅接受具名 `--title`（以 `-` 开头用 `--title=<值>`）；同名幂等返回 `applied: false, unchanged: true`（免 `--yes`） |
| 末尾追加新内容 | `dtdoc doc update <url\|nodeId> --mode append <内容>` | 仅在末尾新增块。省略定位参数和 `--position` |
| 在指定块之前或之后新增内容 | `dtdoc doc update <url\|nodeId> --mode insert (--block-id <id> \| --match <text>) --position <before\|after> <内容>` | `--position` 必填。用 `--block-id` 锚定保留块时无需 `--force` |
| 替换单块或连续区间 | `dtdoc doc update <url\|nodeId> --mode replace (--block-id <id> \| --match <text> \| --start-block-id <start> --end-block-id <end>) <内容>` | 三种定位方式选一。区间包含两端，起点在终点之前或与终点相同 |
| 删除指定块或清理空段落 | `dtdoc doc update <url\|nodeId> --mode delete (--block-id <id1,id2,...> \| --start-block-id <start> --end-block-id <end> \| --match <text>)` | 可重复传入 `--block-id`，每个 ID 须非空、不重复且存在。至少保留一个顶层块，省略内容和 `--position` |
| 整篇覆写文档（高风险，慎用） | `dtdoc doc update <url\|nodeId> --mode overwrite <内容>` | 仅用于明确的全文重写。省略定位参数和 `--position` |

各模式接受 `--revision <rev>`、`--dry-run`、`--yes` 和 `--force`。表中的 `<内容>` 须为非空 Markdown，通过 `--content <md>`、`--content-file <path>` 或标准输入三选一。只有 `delete` 拒绝内容参数并跳过标准输入。`--match` 仅在可编辑块中做文本子串匹配，须唯一命中。单块 `insert` 和 `replace` 只接受一个非空、不含逗号的 `--block-id`。

## 安全写入流程

同一篇文档由单一上下文串行维护，按顺序执行以下 5 步，每步满足完成条件后再进入下一步：

1. **会话确认（按需）**：首次操作或刚遇认证异常时执行 `dtdoc auth status`，确认 `ok: true` 且 `data.authenticated: true`。
2. **先读定锚**：执行 `dtdoc doc read <url|nodeId> --with-ids`，记录 `nodeId`、权威 `data.revision` 和目标 `blockId`。空段落以 `<!-- block:<id> type:paragraph empty:true -->` 标示；保留块的 `opaqueSubtype`、`opaqueSummary` 可用于辨认卡片内容。
3. **最小变更选路**：按 Golden Route 选择更新模式。多段合表或重构连续章节时，执行一次带 `--start-block-id <start> --end-block-id <end>` 的区间 `replace`；清理无关块与多余空段落时，用一次 `--mode delete --block-id id1,id2,...`；禁止以空白占位替换或整篇 `overwrite` 清行。
4. **`--dry-run` 预检与分级确认门禁**：先带最新 `--revision <rev> --dry-run` 执行，核对 `targetBlocks`、`addedBlocks`、`removedBlocks` 与 `riskSummary`（特别是 `affectsOpaqueBlocks` 与 `affectedOpaqueBlocks`）：
   - **意图明确且无额外风险 → 直接 `--yes` 提交**：原请求已明确目标文档、更新动作与内容/范围，且 `affectsOpaqueBlocks: false`、无目标歧义与并发冲突时，直接带 `--yes` 落盘，无需先在会话里输出完整草稿等待二次确认。
   - **高风险或边界未确认 → 先展摘要再确认**：命中保留块将被移除（`affectsOpaqueBlocks: true`，需 `--force --yes`）、改动范围超出原请求预期（如将局部修改扩大为整篇 `overwrite`）、目标存在歧义或发生 `REVISION_CONFLICT` 时，向用户展示简明**操作摘要（操作类型 + 目标对象 + 影响范围与受影响保留块 ID/子类型/摘要）**，获明确确认后再提交。删除特定保留块时逐一确认后定点执行 `--mode delete --block-id <id> --revision <rev> --force --yes`。
   - `--force` 也会跳过写前 `--revision` 比对（WebSocket 提交仍检测并发冲突）；获得保留块移除授权后，在使用 `--force` 提交前重新读取并核对目标与修订版本，若文档已变化则重新预览。
5. **消费写后回读回执**：`dtdoc doc update` 已内置写后纯 HTTP 回读校验（遇到未压缩增量时自动短暂等待复读直至命中服务端压缩快照）。核验 `ok: true`、`data.applied: true`、`data.verified: true`、`data.newRevision > data.baseRevision`、`data.verification.matchedBlockCount` 及 `data.verification.snapshotCompacted`；仅当 `snapshotCompacted: false`、`WRITE_VERIFICATION_FAILED` 或需额外结构验收时再发起独立 `doc read`。全部满足才可报告写入完成并简要汇报结果。

### 文档标题重命名流程（`dtdoc doc rename`，`ADR-0006`）

修改单篇 `adoc` 的 **文档标题（Document Title）** 时，**唯一路由为 `dtdoc doc rename`**（100% 纯 HTTP，绝不退回浏览器自动化，亦不与正文 `doc update` 混用）：

1. **输入与乐观锁**：新标题通过 `--title <newTitle>`（以 `-` 开头时用 `--title=<newTitle>`）传入；CLI 自动 `trim()` 首尾空白，并在发网前 Fail-Fast 拒绝空串、换行/控制字符及超过 255 字符的值（`INVALID_ARGUMENT`）。已知当前标题且需防并发覆盖时传 `--expected-title <oldTitle>`（标题级 CAS，与正文 `revision` 解耦）。
2. **预检、同名幂等与确认门禁**：
   - 需要预检差异时先传 `--dry-run`（纯 HTTP 零写入）。
   - 用户明确指定目标文档与新标题且无歧义时，直接带 `--yes`（或 `--expected-title <oldTitle> --yes`）落盘；仅当目标或新标题尚未确认、或触发 `REVISION_CONFLICT` 时先向用户展示摘要再确认。
   - 若服务端当前标题与目标标题一致，命令直接零写请求幂等返回 `applied: false`、`unchanged: true`（不触发 `CONFIRMATION_REQUIRED`）。
3. **消费回读回执与正文边界**：正式提交后核验 `ok: true`、`data.applied: true`、`data.verified: true` 及 `data.verification.readBackTitle === newTitle`；`doc rename` **不会**自动同步修改正文 `# H1` 一级标题块，如需同步请单独按上述正文流程执行 `doc update`。

## 富文本块与受控视觉块语法及修订规范

四类双向无损富文本块统一通过标准 Markdown 写入，并与钉钉原生块无损往返（其余复杂块自动作为保留块受保护）：

| 富文本块（类型） | 推荐 Markdown 语法 | 关键边界与降级规则 |
|---|---|---|
| 简单表格（`table`） | 标准 GFM 表格：表头 + `\| --- \|` 分隔行 + 数据行；支持行内格式、行内公式、`<br>` 换行与 `\\|` 转义 | 自动估算列宽并加粗表头；含合并单元格、自定义着色、单元格多块/保留元素或分栏（`sr: true`）的表格维持为保留块 |
| 文本绘图（`text_diagram`） | `` ```mermaid `` 围栏代码块（支持流程图、时序图、状态图、类图、ER 图、甘特图） | 默认写入钉钉原生文本绘图渲染卡片；需纯文本展示代码时用 `` ```text ``；已有画布型流程图（`/lct`）维持为保留块 |
| 简单高亮块（`callout`） | Markdown Alert：`> [!NOTE]`、`> [!TIP]`、`> [!IMPORTANT]`、`> [!WARNING]`、`> [!CAUTION]` | 支持块内多段落、列表、行内格式与公式，按语义映射底色；普通 `> ...` 保持标准引用；嵌套图片/复杂表格等保留元素时整块降级为保留块 |
| 数学公式（行内 / 独立段） | 行内 `$...$`（首尾无空白）与独立公式段 `$$...$$`（单行或多行） | 自动跳过普通货币与孤立 `$`（如 `$100`、`\$`）；可在段落、简单表格单元格与简单高亮块中使用 |

### 受控写入视觉块（本地 PNG `/tp` 与内嵌白板 `/bb`，`ADR-0005`）

以下两类视觉/媒体块支持经统一 `dtdoc doc update`（`insert` / `append` / `replace`）受控写入，但因无法与标准 Markdown 100% 双向无损往返，写入后**继续归类为受保护的保留块（Opaque Block）**：

| 视觉块（类型） | 推荐输入语法 | 路径/结构边界、预检与保护门禁 |
|---|---|---|
| 本地 PNG 内联图片（`img`，`/tp`） | 独立段落仅放一张本地图片：`![alt](./path.png)`（支持 `<path with spaces>` 与可选标题） | 禁止与普通文字混排在同一段落；`--content-file` 相对 Markdown 文件所在目录解析，`--content` / `stdin` 相对当前工作目录（`cwd`）解析。写前本地校验 PNG 魔数、`IHDR` 像素宽高与体积上限（20 MiB），**禁止远程 `http://` / `https://` / `data:` URL**（Fail-Fast 返回 `INVALID_ARGUMENT`）。`--dry-run` 仅本地预检（**零上传**、零 WS）；`--yes` 后走纯 HTTP 两步直传并回读核验 `src` 与 `resourceId` |
| 内嵌白板（`card`，`/bb`） | 顶层围栏代码块 `` ```dingtalk-whiteboard `` 或别名 `` ```whiteboard ``，输入高层声明式 JSON（`layout: "swimlane" \| "flow"`、`title`、`height` 300–1200、`lanes`、`stages`、`nodes`、`edges`） | 免手算像素坐标，由 `dtdoc` 确定性自动布局并原子提交同包插件与磁吸箭头；非法 JSON、未知字段、空 `nodes`、悬空引用或自环均写前报 `INVALID_ARGUMENT`；不可嵌套于高亮块内。`doc read --with-ids` / `--format json` 识别为 `opaqueSubtype: "whiteboard"` 并自动提取关键标题/节点文案为 `opaqueSummary` |

- **块级修订与保留块门禁**：
  - 修改已有表格、文本绘图、高亮块或含公式段落时，先执行 `dtdoc doc read <url|nodeId> --with-ids` 获取目标 `blockId` 与最新 `revision`，再以完整 Markdown 执行整块 `dtdoc doc update <url|nodeId> --mode replace --block-id <id> --revision <rev> --content-file <path> --dry-run`，按安全写入流程确认并提交。
  - 已写入的本地 PNG 与内嵌白板无节点级局部增量编辑子命令：以它们作为 `--mode insert --block-id <id> --position before|after` 锚点时**无需 `--force`**；后续对其执行 `replace` / `delete` 将触发 `OPAQUE_BLOCK_PROTECTED`，对含它们的文档执行 `overwrite` 将触发 `UNSUPPORTED_OVERWRITE_RISK`，须按安全写入流程展示影响摘要并获用户明确确认后再带 `--force --yes` 提交。

## 标准错误码最短恢复路径

| 错误码（退出码） | 含义 | 最短恢复路径 |
|---|---|---|
| `AUTH_MISSING` (3) | 无本地网页会话且未设 `DINGTALK_COOKIE` | 停止操作，引导用户在本机终端执行 `dtdoc auth login` 后重试 |
| `AUTH_EXPIRED` (3) | 网页会话已过期或被重定向至登录页 | 停止写入，引导用户重新执行 `dtdoc auth login`（或刷新 `DINGTALK_COOKIE`）后继续 |
| `INVALID_NODE_REF` (2) | URL 或 `nodeId` 非法 | 要求用户提供 `https://alidocs.dingtalk.com/i/nodes/<nodeId>` 或合法 `nodeId`（4–128 位），不猜测链接 |
| `UNSUPPORTED_CONTENT_TYPE` (5) | 目标文档节点不是文字文档（`adoc`）（读写与 `doc rename` 均受限） | 立即停止，向用户报告 `details` 中检测到的实际内容类型，说明超出当前支持范围 |
| `TARGET_NOT_FOUND` (5) | 目标文档节点或目标块不存在，或 `--match` 未命中可编辑块 | 重新 `dtdoc doc read <url\|nodeId> --with-ids` 核对节点与最新块清单；若 `details.skippedOpaqueCandidates` 有值，说明命中了保留块，需确认是否改用 `--block-id` |
| `AMBIGUOUS_MATCH` (5) | `--match` 命中多个文档块 | 禁止默认第一项；向用户展示 `details.candidates`（`blockId` 与 `textPreview`），改用更精确的 `--match` 或指定唯一 `--block-id` |
| `REVISION_CONFLICT` (4) | 正文修订版本冲突，或 `doc rename` 的 `--expected-title` 与当前文档标题不匹配 | 正文场景重新 `dtdoc doc read <url\|nodeId> --with-ids` 获取最新 `revision`；改名场景查看 `details.expectedTitle` 与 `details.currentTitle`，向用户确认是否基于最新标题重命名，禁止静默强覆盖 |
| `OPAQUE_BLOCK_PROTECTED` (4) | `replace` 或 `delete` 会移除保留块且未传 `--force` | 查看 `details.affectedOpaqueBlocks` 或预览的 `riskSummary.affectedOpaqueBlocks`。按安全写入流程逐一确认受影响的保留块，再带 `--force --yes` 提交 |
| `UNSUPPORTED_OVERWRITE_RISK` (4) | `overwrite` 命中含保留块的文档且未传 `--force` | 展示 `details.affectedOpaqueBlocks`，优先改为局部模式；确需整篇覆写并获授权后传 `--force --yes` |
| `CONFIRMATION_REQUIRED` (4) | 通过写前检查后，实际写入或改名缺少 `--yes`（`doc rename` 同名幂等不触发） | 向用户展示操作类型、目标与影响摘要（必要时先 `--dry-run` 预览）；获明确确认后补 `--yes` 执行，禁止静默自动重试 |
| `WRITE_VERIFICATION_FAILED` (6) | 写提交（正文 WS 或 `doc rename` 纯 HTTP）后纯 HTTP 回读校验未通过 | **禁止自动重试写入**（防止重复追加）；立即执行 `dtdoc doc read <url\|nodeId> --with-ids` 核查线上真实正文/标题状态并向用户报告差异 |
| `PROTOCOL_ERROR` (6) | 网络异常、WS 超时或协议响应异常 | 发生在读/预览阶段可重试一次；发生在写提交阶段必须先 `dtdoc doc read <url\|nodeId> --with-ids` 确认是否已落地，禁止盲目重发写入 |
| `INVALID_ARGUMENT` (2) | 命令名或参数组合错误（空内容、`doc rename` 标题为空/含换行或控制字符/超过 255 字符或被服务端命名规则拒绝、互斥参数等） | 对照 Golden Route 修正参数后重试（`-` 开头标题改用 `--title=<值>`），不盲猜未声明 flag |

## 产品边界

- **仅支持**：通过已知 URL 或 `nodeId` 操作单篇**已有**文字文档（`adoc`）文档节点——涵盖正文读取、纯 HTTP 修改**文档标题（Document Title）**（`dtdoc doc rename`，`ADR-0006`），以及正文块级更新（标准文本块、四类双向无损富文本块，以及本地 PNG `/tp` 与声明式内嵌白板 `/bb` 两类受控写入视觉块）；兼容知识库与个人文档空间。
- **不支持**：单条命令同时修改文档标题与正文、自动同步正文 `# H1` 标题块、知识库空间枚举、目录树浏览/新建/复制/移动/删除文档节点、协作者权限与分享、评论、非 PNG 图片或通用附件上传、远程图片 URL 自动抓取、非 `adoc` 内容类型（电子表格 `axls`、多维表 `able`、脑图 `amind`、独立白板 `adraw`、演示文稿 `appt`，亦不支持对非 `adoc` 节点改名），以及画布型流程图（`/lct`）、内嵌脑图（`/nt`）、路线图（`/lxt`）、复杂合并/着色表格、分栏布局等保留块的写入编辑（可读取摘要并按上述流程定点删除）。遇到越界请求直接说明能力边界并停止。
